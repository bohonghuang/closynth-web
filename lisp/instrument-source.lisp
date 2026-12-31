(in-package #:closynth-web)

(defconstant +instrument-chunk-size+ 2048)

(defun instrument-source-identity (voice)
  (when (audio-source-voice-p voice)
    (flet ((identity-of (source) (audio-source-coerce source '(not wrapper-audio-source))))
      (let ((source (audio-source-voice-source voice)))
        (if (vectorp source) (map 'vector #'identity-of source) (identity-of source))))))

(defun independent-instrument-source (source)
  (if (not (wrapper-audio-source-p source))
      source
      (let* ((child (wrapper-audio-source-source source))
             (raw (independent-instrument-source child)))
        (cond ((typep source 'resampled-source) raw)
              ((stateful-dpcm-source-p source)
               ;; Preserve the decoder wrapper's subtype, but not its mutable caches.
               (let ((copy (copy-structure source)))
                 (setf (wrapper-audio-source-source copy) raw
                       (stateful-dpcm-source-current-state copy) (closynth::dpcm-source-invalid-state raw)
                       (stateful-dpcm-source-seek-state copy) (closynth::dpcm-source-invalid-state raw))
                 copy))
              ((eq child raw) source)
              (t (let ((copy (copy-structure source)))
                   (setf (wrapper-audio-source-source copy) raw)
                   copy))))))

(defstruct instrument-ear
  source decoder period origin position (fresh-p t) ended-p)

(defun instrument-voice-ears (voice)
  (if (audio-source-voice-p voice)
      (let ((origin (audio-source-voice-position voice)))
        (flet ((make-ear (source)
                 (let* ((raw (independent-instrument-source source))
                        (decoder (audio-source-coerce raw '(or stateful-dpcm-source atomic-audio-source)))
                        (period (if (plusp (audio-source-period (audio-source-coerce raw 'atomic-audio-source)))
                                    (audio-source-period raw)
                                    0)))
                   (make-instrument-ear :source raw :decoder (when (stateful-dpcm-source-p decoder) decoder)
                                        :period period :origin origin :position origin :ended-p (zerop period)))))
          (let ((source (audio-source-voice-source voice)))
            (if (vectorp source) (map 'vector #'make-ear source) (vector (make-ear source))))))
      #()))

(defun instrument-period (ears)
  ;; Normally both ears agree. For unlike ears, use the shortest nonempty
  ;; period as the common span; a missing ear does not cut off the other.
  (loop with period = 0 for ear across ears for n = (instrument-ear-period ear)
        when (plusp n) do (setf period (if (zerop period) n (min period n)))
        finally (return period)))

(defun instrument-source-rate (voice ears)
  (let ((sample-rate nil))
    (loop for ear across ears do
      (loop for source = (instrument-ear-source ear) then (wrapper-audio-source-source source)
            while (wrapper-audio-source-p source) do
              (when (typep source 'sampled-source)
                (let ((rate (sampled-source-mid-c-frequency source)))
                  (when (plusp rate) (return-from instrument-source-rate rate)))
                (let ((rate (sampled-source-sample-rate source)))
                  (when (and (not sample-rate) (plusp rate)) (setf sample-rate rate))))))
    (or sample-rate
        (letf (((voice-key voice) 60) ((voice-pitch voice) 0.0))
          (let ((rate (voice-frequency voice)))
            (if (plusp rate) rate (key-frequency 60.0)))))))

(defun reset-instrument-ear (ear)
  (setf (instrument-ear-position ear) (instrument-ear-origin ear)
        (instrument-ear-fresh-p ear) t
        (instrument-ear-ended-p ear) (zerop (instrument-ear-period ear)))
  (let ((decoder (instrument-ear-decoder ear)))
    (when decoder
      (setf (dpcm-source-state-position (stateful-dpcm-source-current-state decoder)) most-positive-fixnum
            (dpcm-source-state-position (stateful-dpcm-source-seek-state decoder)) most-positive-fixnum))))

(defun render-instrument-ear (ear buffer start end)
  (if (or (instrument-ear-ended-p ear) (= start end))
      0
      (multiple-value-bind (position count)
          (audio-source-render (instrument-ear-source ear) (instrument-ear-position ear) buffer start end)
        (setf (instrument-ear-position ear) position
              (instrument-ear-ended-p ear) (< count (- end start)))
        (when (plusp count) (setf (instrument-ear-fresh-p ear) nil))
        count)))

(defun instrument-wave-trace (ear buffer frames bins)
  (let ((trace (js:new (js:global "Float32Array") (* 2 bins))))
    (when (zerop bins) (return-from instrument-wave-trace (values trace 0)))
    (loop with bin = 0 with edge = (floor frames bins)
          with low = most-positive-single-float with high = most-negative-single-float
          with rendered = 0
          while (< rendered frames) do
            (let* ((request (min (length buffer) (- frames rendered)))
                   (count (render-instrument-ear ear buffer 0 request)))
              (dotimes (i count)
                (let ((sample (aref buffer i)))
                  (setf low (min low sample) high (max high sample))
                  (incf rendered)
                  (when (= rendered edge)
                    (js:set trace (* 2 bin) low)
                    (js:set trace (1+ (* 2 bin)) high)
                    (setf low most-positive-single-float high most-negative-single-float
                          edge (floor (* (1+ (incf bin)) frames) bins)))))
              (when (< count request)
                ;; If a source stops inside a bin, the unrendered tail is silent.
                (when (<= low high)
                  (js:set trace (* 2 bin) (min 0.0 low))
                  (js:set trace (1+ (* 2 bin)) (max 0.0 high)))
                (return (values trace rendered))))
          finally (return (values trace rendered)))))

(defun instrument-wave (voice width)
  (let* ((ears (instrument-voice-ears voice))
         (period (instrument-period ears))
         (unbounded (>= period most-positive-fixnum))
         (frames (cond ((not (plusp width)) 0) (unbounded width) (t period)))
         (bins (min frames (max 0 width)))
         (buffer (sample-buffer (min +instrument-chunk-size+ frames)))
         (traces (make-array (length ears)))
         (rendered 0))
    (dotimes (i (length ears))
      (multiple-value-bind (trace count) (instrument-wave-trace (aref ears i) buffer frames bins)
        (setf (aref traces i) trace rendered (max rendered count))))
    (when (and unbounded (< rendered frames))
      (setf frames rendered)
      (map-into traces (lambda (trace) (js:call trace "subarray" 0 (* 2 frames))) traces))
    (js:object "frames" frames "traces" traces)))

(defstruct (instrument-audition (:constructor %make-instrument-audition))
  ears resamplers ratio buffer)

(defun make-instrument-audition (voice output-rate)
  (let ((ears (instrument-voice-ears voice)))
    (when (and (plusp output-rate) (plusp (instrument-period ears)))
      (let* ((ratio (/ (instrument-source-rate voice ears) (float output-rate 1.0)))
             (block (max 1 (floor +instrument-chunk-size+ (max 1.0 ratio))))
             ;; Room for the resampler's fractional phase plus the block's fetch.
             (capacity (+ 2 (ceiling (* ratio block)))))
        (%make-instrument-audition
         :ears ears :ratio ratio :buffer (sample-buffer block)
         :resamplers (map 'vector (lambda (ear)
                                   (unless (instrument-ear-ended-p ear)
                                     (make-nearest-resampler :fetch-buffer (sample-buffer capacity))))
                          ears))))))

(defun instrument-audition-render (ear resampler ratio buffer count)
  (flet ((fetch (target start end) (render-instrument-ear ear target start end)))
    (declare (dynamic-extent #'fetch))
    (resampler-render resampler #'fetch ratio buffer 0 count)))

(defun mix-instrument-audition (cursor pcm frames)
  (unless cursor (return-from mix-instrument-audition (values nil nil)))
  (let* ((ears (instrument-audition-ears cursor))
         (resamplers (instrument-audition-resamplers cursor))
         (buffer (instrument-audition-buffer cursor))
         (mono (= (length ears) 1)))
    (loop for offset from 0 below frames by (length buffer)
          for count = (min (- frames offset) (length buffer))
          while (some #'identity resamplers) do
            (dotimes (i (length ears))
              (let ((ear (aref ears i)) (resampler (aref resamplers i)))
                (when resampler
                  (let ((written (instrument-audition-render ear resampler (instrument-audition-ratio cursor)
                                                              buffer count)))
                    (loop for j below written for index from (+ (* 2 offset) i) by 2
                          for sample = (aref buffer j) do
                            (js:set pcm index (+ (js:get pcm index) sample))
                            (when mono (js:set pcm (1+ index) (+ (js:get pcm (1+ index)) sample))))
                    (when (or (< written count)
                              (and (instrument-ear-ended-p ear) (zerop (resampler-fetch-index resampler))))
                      (setf (aref resamplers i) nil)))))))
    (let ((i (position-if #'identity resamplers)))
      (if i
          (values t (instrument-ear-position (aref ears i)))
          (progn
            (setf (instrument-audition-ears cursor) #() (instrument-audition-resamplers cursor) #())
            (values nil nil))))))

(defstruct (instrument-export (:constructor %make-instrument-export))
  ears buffers period remaining cached-p (offset 0))

(defun fill-instrument-export-ear (ear buffer end repeat-p)
  (loop with start = 0 while (< start end) do
    (let* ((fresh (instrument-ear-fresh-p ear))
           (count (render-instrument-ear ear buffer start end)))
      (incf start count)
      (when (< start end)
        (if (and repeat-p (or (plusp count) (not fresh)))
            (reset-instrument-ear ear)
            (progn (fill buffer 0.0 :start start :end end) (return)))))))

(defun make-instrument-export (voice)
  (let* ((ears (instrument-voice-ears voice))
         (channels (length ears)))
    (when (zerop channels) (return-from make-instrument-export (values nil 0 0)))
    (let* ((rate (max 1 (round (instrument-source-rate voice ears))))
           (period (instrument-period ears))
           (finite (< period most-positive-fixnum))
           (frames (cond ((not finite) (* 10 rate))
                         ((zerop period) 0)
                         (t (* period (ceiling rate period)))))
           (cached (and finite (<= 1 period +instrument-chunk-size+) (< period frames)))
           (buffers (if cached (make-array channels)
                        (vector (sample-buffer (min frames +instrument-chunk-size+))))))
      (when cached
        (dotimes (i channels)
          (let ((buffer (sample-buffer period)))
            (fill-instrument-export-ear (aref ears i) buffer period t)
            (setf (aref buffers i) buffer))))
      (values (%make-instrument-export :ears ears :buffers buffers :period (when finite period)
                                       :remaining frames :cached-p cached)
              rate channels))))

(defun instrument-export-next (cursor)
  (when (and cursor (plusp (instrument-export-remaining cursor)))
    (let* ((ears (instrument-export-ears cursor))
           (buffers (instrument-export-buffers cursor))
           (period (instrument-export-period cursor))
           (cached (instrument-export-cached-p cursor))
           (offset (instrument-export-offset cursor))
           (channels (length ears))
           (count (min (instrument-export-remaining cursor) +instrument-chunk-size+
                       (if (and period (not cached)) (- period offset) +instrument-chunk-size+)))
           (pcm (js:new (js:global "Float32Array") (* channels count))))
      (dotimes (i channels)
        (let ((ear (aref ears i)) (buffer (aref buffers (if cached i 0))))
          (unless cached
            (when (and period (zerop offset) (not (instrument-ear-fresh-p ear)))
              (reset-instrument-ear ear))
            (fill-instrument-export-ear ear buffer count period))
          (loop with limit = (if cached period count)
                for j = (if cached offset 0) then (if (= (1+ j) limit) 0 (1+ j))
                for index from i by channels repeat count do
                  (js:set pcm index (aref buffer j)))))
      (when period (setf (instrument-export-offset cursor) (mod (+ offset count) period)))
      (decf (instrument-export-remaining cursor) count)
      pcm)))
