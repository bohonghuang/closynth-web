(in-package #:closynth-web)

(defstruct (inspector-channel (:include channel))
  factory)

(defun inspector-factory (channel)
  ;; Voice factories can update channel slots (for example, the previous note).
  ;; Never let a probe or isolated note write those slots on the player channel.
  (let ((factory (copy-structure channel)))
    (setf (channel-volume factory) 1.0
          (channel-pan factory) 0.0
          (channel-pitch factory) 0.0
          (channel-voices factory) (make-array 0 :element-type 'voice :adjustable t :fill-pointer 0))
    factory))

(defmethod channel-voice ((channel inspector-channel) &key key velocity (lookup-key key))
  (let ((voice (channel-voice (inspector-channel-factory channel) :key lookup-key :velocity velocity)))
    (setf (voice-key voice) key)
    ;; The base CHANNEL-VOICE around method binds all channel modifiers to CHANNEL.
    voice))

(defstruct instrument-entry id keys voice factory)

(defstruct instrument-inspector
  channel index
  (isolated (make-inspector-channel))
  (identities (make-hash-table :test 'equalp))
  (entries (make-hash-table))
  (seen (make-hash-table :test 'eq))
  (next-seen (make-hash-table :test 'eq))
  (natural-notes (make-hash-table :test 'equal))
  (isolated-notes (make-hash-table :test 'equal))
  (catalog-dirty t) (next-id 128)
  (buffers (make-array 2 :element-type '(simple-array single-float (*))
                        :initial-contents (list (sample-buffer 0) (sample-buffer 0))))
  audition export)

(defvar *instrument-inspector* nil)

(defun inspector-player-channel (index)
  (let ((channels (player-channels (session-player *session*))))
    (when (< -1 index (length channels))
      (aref channels index))))

(defun instrument-valid ()
  (let ((inspector *instrument-inspector*))
    (if (and inspector *session*
             (eq (instrument-inspector-channel inspector)
                 (inspector-player-channel (instrument-inspector-index inspector))))
        t :false)))

(defun inspector-key-label (ascending-keys)
  (with-output-to-string (label)
    (loop with keys = ascending-keys
          for first = (pop keys) for last = first for separator = "" then "_" while first do
            (loop while (and keys (= (first keys) (1+ last))) do (setf last (pop keys)))
            (format label "~A~D" separator first)
            (when (/= first last) (format label "-~D" last)))))

(defun inspector-save-entry (inspector identity voice keys factory)
  (let* ((key (car keys))
         (entries (instrument-inspector-entries inspector))
         (id (if (gethash key entries) (prog1 (instrument-inspector-next-id inspector)
                                        (incf (instrument-inspector-next-id inspector)))
                 key))
         (entry (make-instrument-entry :id id :keys keys :voice voice :factory factory)))
    (setf (gethash id entries) entry
          (gethash identity (instrument-inspector-identities inspector)) entry
          (instrument-inspector-catalog-dirty inspector) t)
    entry))

(defun inspector-probe (inspector)
  (with-live-settings (*session*)
    (let* ((*bpm* (player-bpm (session-player *session*)))
           (factory (inspector-factory (instrument-inspector-channel inspector)))
           (groups (make-hash-table :test 'equalp))
           (order nil))
      (dotimes (key 128)
        (let ((voice (handler-case (channel-voice factory :key key :velocity 1.0)
                       (error () nil))))
          (when (audio-source-voice-p voice)
            (let* ((identity (instrument-source-identity voice))
                   (group (gethash identity groups)))
              (if group
                  (push key (cdr group))
                  (progn
                    (setf (gethash identity groups) (list voice key))
                    (push identity order)))))))
      (dolist (identity (nreverse order))
        (unless (gethash identity (instrument-inspector-identities inspector))
          (let ((group (gethash identity groups)))
            (inspector-save-entry inspector identity (car group) (nreverse (cdr group)) factory)))))))

(defun inspector-observe-entry (inspector identity voice)
  ;; A note can use a velocity layer or a program the current factory no
  ;; longer selects. The saved display voice must start at the raw origin.
  (let* ((key (voice-key voice))
         (factory (inspector-factory (instrument-inspector-channel inspector)))
         (fresh (handler-case (channel-voice factory :key key :velocity (voice-velocity voice))
                  (error () nil))))
    (unless (and (audio-source-voice-p fresh) (equalp identity (instrument-source-identity fresh)))
      (setf fresh (copy-structure voice) (audio-source-voice-position fresh) 0))
    (inspector-save-entry inspector identity fresh (list key) factory)))

(defun instrument-catalog ()
  (let ((inspector *instrument-inspector*))
    (if (instrument-inspector-catalog-dirty inspector)
        (prog1
            (map 'vector (lambda (entry)
                           (let ((keys (instrument-entry-keys entry)))
                             (js:object "id" (instrument-entry-id entry) "name" (inspector-key-label keys)
                                        "keys" (coerce keys 'vector))))
                 (sort (alexandria:hash-table-values (instrument-inspector-entries inspector))
                       #'< :key #'instrument-entry-id))
          (setf (instrument-inspector-catalog-dirty inspector) nil))
        :null)))

(defun instrument-open (index object-id)
  (let ((channel (and *session* (inspector-player-channel index))))
    (unless (and channel (closynth::channel-valid-p channel)
                 (eql object-id (slot-object-id *session* channel)))
      (error "The channel is no longer available"))
    (let ((inspector (make-instrument-inspector :channel channel :index index)))
      (inspector-probe inspector)
      (setf *instrument-inspector* inspector)
      (instrument-catalog))))

(defun inspector-release-natural (inspector key)
  (let ((event (make-event-note-off :key key)))
    (declare (dynamic-extent event))
    (event-emit event (instrument-inspector-channel inspector))))

(defun instrument-release-natural ()
  (when *instrument-inspector*
    (let* ((inspector *instrument-inspector*) (notes (instrument-inspector-natural-notes inspector)))
      (maphash (lambda (token key) (declare (ignore token)) (inspector-release-natural inspector key)) notes)
      (clrhash notes)))
  nil)

(defun instrument-close ()
  (instrument-release-natural)
  (setf *instrument-inspector* nil))

(defun instrument-note (token key velocity instrument natural)
  (let* ((inspector *instrument-inspector*)
         (natural-notes (instrument-inspector-natural-notes inspector))
         (isolated-notes (instrument-inspector-isolated-notes inspector))
         (local (instrument-inspector-isolated inspector))
         (natural-key (gethash token natural-notes))
         (isolated-voice (gethash token isolated-notes)))
    (when natural-key
      (remhash token natural-notes)
      (unless (loop for other being the hash-values of natural-notes thereis (= other natural-key))
        (inspector-release-natural inspector natural-key)))
    (when isolated-voice
      (voice-release isolated-voice)
      (remhash token isolated-notes))
    (when (not (minusp key))
      (handler-case
          (with-live-settings (*session*)
            (let* ((channel (instrument-inspector-channel inspector))
                   (*bpm* (player-bpm (session-player *session*)))
                   (velocity (float velocity 1.0)))
              (if natural
                  (let ((event (make-event-note-on :key key :velocity velocity)))
                    (declare (dynamic-extent event))
                    (when (event-emit event channel) (setf (gethash token natural-notes) key)))
                  (let* ((entry (gethash instrument (instrument-inspector-entries inspector)))
                         (lookup (if entry (if (member key (instrument-entry-keys entry)) key
                                               (car (instrument-entry-keys entry))) key)))
                    (setf (inspector-channel-factory local) (if entry (instrument-entry-factory entry)
                                                                (inspector-factory channel)))
                    (let ((voice (channel-voice local :key key :lookup-key lookup :velocity velocity)))
                      (setf (gethash token isolated-notes) voice)
                      (vector-push-extend voice (channel-voices local)))))))
        (error () nil))))
  nil)

(defun instrument-activity (natural)
  (let* ((inspector *instrument-inspector*)
         (seen (instrument-inspector-seen inspector))
         (next-seen (instrument-inspector-next-seen inspector))
         (identities (instrument-inspector-identities inspector))
         (ages (make-hash-table))
         (keys (vector 0 0 0 0))
         (youngest nil) (youngest-time nil) (probed nil))
    (clrhash next-seen)
    (flet ((collect-voices (channel)
             (loop for voice across (channel-voices channel)
                   when (and (audio-source-voice-p voice) (not (voice-dead-p voice))) do
                     (let* ((time (max 0 (voice-time voice)))
                            (key (voice-key voice))
                            (entry (or (gethash voice seen)
                                       (let ((identity (instrument-source-identity voice)))
                                         (or (gethash identity identities)
                                             (progn
                                               (unless probed (inspector-probe inspector) (setf probed t))
                                               (gethash identity identities))
                                             (inspector-observe-entry inspector identity voice)))))
                            (id (instrument-entry-id entry)))
                       (setf (gethash voice next-seen) entry)
                       (when (< time 0.5)
                         (setf (gethash id ages) (min time (gethash id ages time))))
                       (when (or (not youngest-time) (<= time youngest-time))
                         (setf youngest id youngest-time time))
                       (when (and (<= 0 key 127) (plusp (voice-volume voice)))
                         (let ((word (ash key -5)))
                           (setf (aref keys word) (logior (aref keys word) (ash 1 (logand key 31))))))))))
      (when natural (collect-voices (instrument-inspector-channel inspector)))
      (collect-voices (instrument-inspector-isolated inspector)))
    (rotatef (instrument-inspector-seen inspector) (instrument-inspector-next-seen inspector))
    (js:object "youngest" (or youngest :null) "keys" keys
               "ages" (coerce (loop for id being the hash-keys of ages using (hash-value time)
                                     collect (vector id time)) 'vector))))

(defun instrument-waveform (id width)
  (with-live-settings (*session*)
    (instrument-wave (instrument-entry-voice (gethash id (instrument-inspector-entries *instrument-inspector*))) width)))

(defun instrument-audition (id rate)
  (if (setf (instrument-inspector-audition *instrument-inspector*)
            (unless (minusp id)
              (with-live-settings (*session*)
                (make-instrument-audition (instrument-entry-voice (gethash id (instrument-inspector-entries *instrument-inspector*))) rate))))
      t :false))

(defun instrument-export-start (id)
  (with-live-settings (*session*)
    (multiple-value-bind (export rate channels)
        (make-instrument-export (instrument-entry-voice (gethash id (instrument-inspector-entries *instrument-inspector*))))
      (setf (instrument-inspector-export *instrument-inspector*) export)
      (js:object "rate" rate "channels" channels))))

(defun instrument-export-chunk ()
  (or (instrument-export-next (instrument-inspector-export *instrument-inspector*)) :null))

(defun instrument-render (pcm frames rate)
  (let* ((inspector *instrument-inspector*) (channel (instrument-inspector-isolated inspector))
         (buffers (instrument-inspector-buffers inspector))
         (audition (instrument-inspector-audition inspector))
         (*sample-rate* rate) (*render-interval* (/ frames rate)) (*tick-interval* *render-interval*)
         (*bpm* (player-bpm (session-player *session*))))
    (unless (= (length (aref buffers 0)) frames)
      (setf (aref buffers 0) (sample-buffer frames) (aref buffers 1) (sample-buffer frames)))
    (channel-tick channel)
    (if (plusp (length (channel-voices channel)))
        (let ((left (fill (aref buffers 0) 0.0)) (right (fill (aref buffers 1) 0.0)))
          (channel-render channel buffers 0 frames)
          (loop for i below frames for j from 0 by 2 do
            (js:set pcm j (aref left i)) (js:set pcm (1+ j) (aref right i))))
        (js:call pcm "fill" 0 0 (* frames 2)))
    (let ((active (if (plusp (length (channel-voices channel))) t :false)))
      (if audition
          (multiple-value-bind (playing position) (mix-instrument-audition audition pcm frames)
            (unless playing (setf (instrument-inspector-audition inspector) nil))
            (js:object "active" active "playing" (if playing t :false) "position" (or position -1)))
          active))))

(js:export "instrumentOpen" #'instrument-open)
(js:export "instrumentClose" #'instrument-close)
(js:export "instrumentValid" #'instrument-valid)
(js:export "instrumentCatalog" #'instrument-catalog)
(js:export "instrumentNote" #'instrument-note)
(js:export "instrumentReleaseNatural" #'instrument-release-natural)
(js:export "instrumentActivity" #'instrument-activity)
(js:export "instrumentWaveform" #'instrument-waveform)
(js:export "instrumentAudition" #'instrument-audition)
(js:export "instrumentRender" #'instrument-render)
(js:export "instrumentExportStart" #'instrument-export-start)
(js:export "instrumentExportChunk" #'instrument-export-chunk)
