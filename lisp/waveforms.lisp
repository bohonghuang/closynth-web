(in-package #:closynth-web)

(defconstant +channel-scope+ 1)
(defconstant +voice-scope+ 2)
(defconstant +source-scope+ 3)
(defconstant +intrinsic-scope+ 4)

(defparameter *scope-trigger-edge* :rising)

(deftype samples () '(simple-array single-float (*)))

(defun sample-buffer (size)
  (make-array size :element-type 'single-float :initial-element 0.0))

(defun stereo-scratch ()
  (make-array 2 :element-type 'samples :initial-contents (list (sample-buffer 0) (sample-buffer 0))))

(defvar *scope-stereo* (stereo-scratch))
(defvar *muted-voice-scope-stereo* (stereo-scratch))
(defvar *scope-mode* 0)
(defvar *scope-block* 0)
(defvar *scope-capacity* 0)
(defvar *scope-traces* (make-hash-table :test 'eq))
(defvar *scope-spares* (make-array 0 :adjustable t :fill-pointer 0))

(defstruct scope-trace
  (data (sample-buffer 0) :type samples)
  (head 0 :type fixnum)
  (count 0 :type fixnum)
  (block -1 :type fixnum))

(defun reset-scope ()
  (maphash (lambda (owner trace)
             (declare (ignore owner))
             (vector-push-extend trace *scope-spares*))
           *scope-traces*)
  (clrhash *scope-traces*))

(defun scope-trace-for (owner)
  (or (gethash owner *scope-traces*)
      (let ((trace (if (plusp (length *scope-spares*)) (vector-pop *scope-spares*) (make-scope-trace))))
        (unless (= (length (scope-trace-data trace)) *scope-capacity*)
          (setf (scope-trace-data trace) (sample-buffer *scope-capacity*)))
        (setf (scope-trace-count trace) 0 (scope-trace-head trace) 0
              (gethash owner *scope-traces*) trace))))

(defun clear-stereo (stereo start end)
  (declare (type stereo-buffer stereo) (type fixnum start end))
  (dotimes (ear 2)
    (when (< (length (aref stereo ear)) end)
      (setf (aref stereo ear) (sample-buffer end)))
    (fill (aref stereo ear) 0.0 :start start :end end))
  stereo)

(defun mix-stereo (source target start end)
  (declare (optimize (speed 3)) (type stereo-buffer source target) (type fixnum start end))
  (dotimes (ear 2)
    (let ((from (aref source ear)) (into (aref target ear)))
      (declare (type samples from into))
      (loop for i of-type fixnum from start below end do (incf (aref into i) (aref from i))))))

(defun capture-scope (owner stereo start end)
  (declare (type stereo-buffer stereo) (type fixnum start end))
  (let* ((trace (scope-trace-for owner))
         (data (scope-trace-data trace))
         (capacity (length data))
         (head (scope-trace-head trace))
         (count (- end start))
         (first (min count (- capacity head))))
    (when (< (scope-trace-block trace) (1- *scope-block*))
      (setf (scope-trace-count trace) 0))
    ;; Fold straight into the ring; render-stereo-to-mono accumulates.
    (fill data 0.0 :start head :end (+ head first))
    (render-stereo-to-mono stereo start (+ start first) data head (+ head first))
    (when (< first count)
      (fill data 0.0 :end (- count first))
      (render-stereo-to-mono stereo (+ start first) end data 0 (- count first)))
    (setf (scope-trace-block trace) *scope-block*
          (scope-trace-head trace) (logand (+ head count) (1- capacity))
          (scope-trace-count trace) (min capacity (+ (scope-trace-count trace) count)))))

;; Intercept the CLI mute/solo filter only for isolated scope renders.
(defmethod channel-render :around ((channel channel) (buffers vector) start end)
  (if (and (plusp *scope-mode*) (plusp (length (channel-voices channel))))
      (let* ((channel-p (= *scope-mode* +channel-scope+))
             (disabled closynth-cli:*disabled-channels*)
             (muted (and disabled (plusp (hash-table-count disabled))
                         (gethash (position channel (player-channels closynth-cli:*player*)) disabled))))
        (if (or channel-p muted)
            (let ((scratch (clear-stereo (if channel-p *scope-stereo* *muted-voice-scope-stereo*) start end))
                  (closynth-cli:*disabled-channels* nil))
              (multiple-value-prog1 (call-next-method channel scratch start end)
                (when channel-p (capture-scope channel scratch start end))
                (unless muted (mix-stereo scratch buffers start end))))
            (call-next-method)))
      (call-next-method)))

(defmethod voice-render :around ((voice voice) buffers start end)
  (if (= *scope-mode* +voice-scope+)
      (let ((scratch (clear-stereo *scope-stereo* start end)))
        (multiple-value-prog1 (call-next-method voice scratch start end)
          (capture-scope voice scratch start end)
          (mix-stereo scratch buffers start end)))
      (call-next-method)))

(defun render-with-scope (player mode)
  (incf *scope-block*)
  (let ((*scope-mode* mode))
    (when (plusp mode)
      ;; A power-of-two ring holds at least 62.5 ms, independent of engine FPS.
      (let ((capacity (ash 1 (integer-length (1- (ceiling *sample-rate* 16))))))
        (unless (= *scope-capacity* capacity)
          (reset-scope)
          (setf *scope-capacity* capacity))))
    (player-render player)
    (when (plusp mode)
      (maphash (lambda (owner trace)
                 (unless (= (scope-trace-block trace) *scope-block*)
                   (remhash owner *scope-traces*)
                   (vector-push-extend trace *scope-spares*)))
               *scope-traces*))))

(defun scope-trigger-start (trace count)
  (declare (optimize (speed 3)) (type fixnum count))
  (let* ((data (scope-trace-data trace))
         (mask (1- (length data)))
         (latest (- (scope-trace-head trace) count))
         (earliest (- (scope-trace-head trace) (scope-trace-count trace)))
         (head (scope-trace-head trace))
         (lo (aref data (logand latest mask)))
         (hi lo)
         (rising (ecase *scope-trigger-edge* (:rising t) (:falling nil))))
    (declare (type fixnum mask latest earliest head) (type single-float lo hi))
    ;; Measure the newest display window, including any DC offset.
    (loop for i of-type fixnum from (1+ latest) below head
          for sample of-type single-float = (aref data (logand i mask)) do
            (setf lo (min lo sample) hi (max hi sample)))
    (when (= lo hi) (return-from scope-trigger-start latest))
    (let ((level (+ (* 0.5 lo) (* 0.5 hi))))
      ;; Prefer the newest edge with enough post-trigger history for the whole view.
      (loop for i of-type fixnum downfrom latest above earliest
            for after of-type single-float = (aref data (logand i mask))
            for before of-type single-float = (aref data (logand (1- i) mask))
            when (if rising (and (< before level) (>= after level))
                            (and (> before level) (<= after level))) return i
            finally (return latest)))))

(defvar *preview-depth* nil)
(defvar *preview-fetch-buffers* (make-array 0 :adjustable t :fill-pointer 0))
(defvar *preview-constructors* (make-hash-table :test 'eq))
(defvar *preview-left* (sample-buffer 0))
(defvar *preview-right* (sample-buffer 0))

(defun preview-resampler (live depth)
  (let* ((type (type-of live))
         (constructor
           (or (gethash type *preview-constructors*)
               (setf (gethash type *preview-constructors*)
                     (symbol-function (find-symbol (concatenate 'string "MAKE-" (symbol-name type))
                                                   (symbol-package type)))))))
    (when (= depth (length *preview-fetch-buffers*))
      (vector-push-extend (sample-buffer (length (resampler-fetch-buffer live))) *preview-fetch-buffers*))
    ;; Fresh filter state, but reuse the large fetch buffer at each nesting depth.
    (let* ((buffer (aref *preview-fetch-buffers* depth))
           (preview (funcall constructor :fetch-buffer buffer)))
      (fill buffer 0.0 :end (resampler-fetch-index preview))
      preview)))

(defmethod resampler-render :around ((resampler resampler) fetcher ratio output start end)
  (if *preview-depth*
      (let ((preview (preview-resampler resampler *preview-depth*))
            (*preview-depth* (1+ *preview-depth*)))
        (call-next-method preview fetcher ratio output start end))
      (call-next-method)))

(defmethod audio-source-render :around ((source closynth::stateful-dpcm-source) state output start end)
  (declare (ignore state output start end))
  (if *preview-depth*
      (letf (((closynth::stateful-dpcm-source-current-state source)
              (copy-seq (closynth::stateful-dpcm-source-current-state source)))
             ((closynth::stateful-dpcm-source-seek-state source)
              (copy-seq (closynth::stateful-dpcm-source-seek-state source))))
        (call-next-method))
      (call-next-method)))

(defun render-preview (source intrinsic output width)
  (let ((*preview-depth* 0))
    (nth-value 1 (audio-source-render (if intrinsic (audio-source-coerce source '(not wrapper-audio-source)) source)
                                     0 output 0 width))))

(defun preview-voice (voice intrinsic width)
  (let* ((source (audio-source-voice-source voice))
         (left (if (vectorp source) (aref source 0) source))
         (right (if (vectorp source) (aref source 1) source))
         (count (render-preview left intrinsic *preview-left* width)))
    (unless (eq left right)
      (let ((right-count (render-preview right intrinsic *preview-right* width)))
        (setf count (min count right-count))
        (loop for i below count do
          (setf (aref *preview-left* i) (* 0.5 (+ (aref *preview-left* i) (aref *preview-right* i)))))))
    count))

(defvar *wave-packet* nil)
(defvar *wave-offset* 0)

(defun pack-trace (channel voice data start count)
  (declare (optimize (speed 3)) (type samples data) (type fixnum start count *wave-offset*))
  (when (plusp count)
    (let ((offset *wave-offset*) (length (length data)) (packet *wave-packet*))
      (js:set packet offset channel)
      (js:set packet (+ offset 1) voice)
      (js:set packet (+ offset 2) count)
      (loop for i of-type fixnum from (+ offset 3)
            for j of-type fixnum from (mod start length)
            repeat count do
              (when (= j length) (setf j 0))
              (js:set packet i (aref data j)))
      (incf *wave-offset* (+ 3 count)))))

(defun pack-scope (owner channel voice)
  (let ((trace (gethash owner *scope-traces*)))
    (when (and trace (= (scope-trace-block trace) *scope-block*))
      (let ((count (min (scope-trace-count trace) (max 1 (round *sample-rate* 80)))))
        (pack-trace channel voice (scope-trace-data trace) (scope-trigger-start trace count) count)))))

(defun pack-waveforms (player mode width)
  (let* ((channels (player-channels player))
         (channel-p (= mode +channel-scope+))
         (source-p (or (= mode +source-scope+) (= mode +intrinsic-scope+)))
         (traces (cond (source-p (loop for channel across channels when channel sum (length (channel-voices channel))))
                       (t (hash-table-count *scope-traces*))))
         (*wave-packet* (js:new (js:global "Float32Array")
                                (* traces (+ 3 (if source-p width (max 1 (round *sample-rate* 80)))))))
         (*wave-offset* 0))
    (when (and source-p (> width (length *preview-left*)))
      (setf *preview-left* (sample-buffer width) *preview-right* (sample-buffer width)))
    (loop for channel across channels for index from 0
          when (and channel (closynth::channel-valid-p channel)) do
            (if channel-p
                (pack-scope channel index 0)
                (loop for voice across (channel-voices channel) for ordinal from 0 do
                  (cond ((= mode +voice-scope+) (pack-scope voice index ordinal))
                        ((and (plusp width) (audio-source-voice-p voice) (not (voice-dead-p voice)))
                         (pack-trace index ordinal *preview-left* 0
                                     (preview-voice voice (= mode +intrinsic-scope+) width)))))))
    (js:call *wave-packet* "subarray" 0 *wave-offset*)))
