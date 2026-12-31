(in-package #:closynth-web)

(defstruct settings rate fps subtick speed resampler)
(defstruct track-view
  track events (position -1) (timer 0) (duration 0) (event-serial 0)
  (preview -1) rows catalog array-events-p)

(defun make-event-errors ()
  (make-array 0 :adjustable t :fill-pointer 0))

(defstruct song id name value)
(defstruct library name constructor songs (next-song 0))

(defstruct session
  player library song settings frame-size storage left right
  frozen-tracks track-views channel-class channel-slots channel-fields
  (slot-objects (make-hash-table :test 'eq)) (slot-locks (make-hash-table :test 'eq))
  (disabled (make-hash-table)) (event-errors (make-event-errors)))

(defvar *session* nil)
(defvar *libraries* (make-hash-table))
(defvar *next-library* 0)
(defvar *next-slot-object* 0)

(defun read-settings (object)
  (let* ((name (js:get object "resampler"))
         (class (unless (string-equal name "auto")
                  (or (closynth-cli:find-resampler-class name)
                      (error "Unknown resampler ~A" name)))))
    (make-settings :rate (js:get object "sampleRate") :fps (js:get object "fps")
                   :subtick (js:get object "subtick")
                   :speed (js:get object "speedMilli") :resampler class)))

(defun settings-render-interval (settings)
  (/ (* (settings-fps settings) (settings-subtick settings))))

(defmacro with-build-settings ((settings) &body body)
  `(let ((*sample-rate* (settings-rate ,settings))
         (*render-interval* (settings-render-interval ,settings))
         (closynth-cli:*resampler-override* (settings-resampler ,settings)))
     ,@body))

(defmacro with-live-settings ((session &optional synth) &body body)
  `(let* ((settings (session-settings ,session))
          (*sample-rate* (settings-rate settings))
          (closynth-cli:*event-errors* (session-event-errors ,session))
          (*render-interval* (/ (session-frame-size ,session) *sample-rate*))
          (*tick-interval* (* *render-interval* (/ (settings-speed settings) 1000)))
          (closynth-cli:*player* (session-player ,session))
          (closynth-cli:*resampler-override* (settings-resampler settings))
          (closynth-cli:*disabled-channels* (session-disabled ,session))
          (closynth-cli:*disabled-tracks* (when ,synth (session-frozen-tracks ,session))))
     ,@body))

(defun display-slot-number (value)
  ;; Test the Lisp sentinels before JS loses the integer/float distinction.
  (cond ((or (eql value most-positive-fixnum) (eql value most-positive-single-float)) "∞")
        ((or (eql value most-negative-fixnum) (eql value most-negative-single-float)) "-∞")
        ((typep value '(or float ratio)) (format nil "~,2F" value))
        (t value)))

(defun song-label (song)
  (typecase song
    (string song)
    (pathname (file-namestring song))
    (t (princ-to-string song))))

(defun slot-names (object)
  (mapcar #'c2mop:slot-definition-name (c2mop:class-slots (class-of object))))

(defun read-slot (object slot)
  (when (and (slot-exists-p object slot) (slot-boundp object slot))
    (slot-value object slot)))

(defun channel-slots (channel)
  (when channel
    (loop for slot in (c2mop:class-slots (class-of channel))
          for name = (c2mop:slot-definition-name slot)
          for type = (c2mop:slot-definition-type slot)
          when (and (not (string= name "VOICES"))
                    (or (subtypep type 'real) (subtypep type 'symbol)
                        (readable-field-p (read-slot channel name))))
            collect name)))

(defun readable-field-p (value)
  (or (realp value) (and (symbolp value) (symbol-package value))))

(defun slot-object-id (session object)
  (let ((objects (session-slot-objects session)))
    (or (gethash object objects)
        (setf (gethash object objects) (incf *next-slot-object*)))))

(defun read-slot-expression (source)
  (with-standard-io-syntax
    (let ((*read-eval* nil)
          (*package* (find-package :closynth-web))
          (eof (gensym)))
      (multiple-value-bind (value end) (read-from-string source nil eof)
        (when (or (eq value eof) (not (eq (read-from-string source nil eof :start end) eof)))
          (error "Enter exactly one Lisp value"))
        value))))

(defun edit-object-slot (session object definition action source delta)
  (let* ((slot (c2mop:slot-definition-name definition))
         (locks (session-slot-locks session))
         (entries (gethash object locks))
         (locked (assoc slot entries)))
    (cond ((string= action "unlock")
           (let ((remaining (remove slot entries :key #'car)))
             (if remaining (setf (gethash object locks) remaining) (remhash object locks)))
           (setf locked nil))
          ((not (string= action "read"))
           (let* ((input (read-slot-expression source))
                  (value (if (string= action "step")
                             (etypecase input
                               (integer (+ input delta))
                               (float (+ input (* delta (float 1/10 input))))
                               (boolean (not input)))
                             input)))
             (setf (slot-value object slot) value)
             (cond (locked (setf (cdr locked) value))
                   ((string= action "lock")
                    (setf locked (cons slot value)
                          (gethash object locks) (cons locked entries)))))))
    (let ((value (slot-value object slot)))
      (if (readable-field-p value)
          (with-standard-io-syntax
            (let ((*package* (find-package :closynth-web)))
              (js:object "source" (write-to-string value)
                         "integer" (if (subtypep (c2mop:slot-definition-type definition) 'integer) t :false)
                         "wheel" (if (typep value '(or integer float boolean)) t :false)
                         "locked" (if locked t :false))))
          :null))))

(defun channel-slot (index object-id name action source delta)
  (let* ((session *session*)
         (channels (and session (player-channels (session-player session))))
         (object (and channels (< -1 index (length channels)) (aref channels index))))
    (unless (and object (eql object-id (gethash object (session-slot-objects session)))
                 (closynth::channel-valid-p object))
      (error "This channel is no longer available"))
    (let* ((slot (find name (session-channel-slots session) :test #'string-equal))
           (definition (and slot (find slot (c2mop:class-slots (class-of object))
                                       :key #'c2mop:slot-definition-name))))
      (unless (and definition (slot-boundp object slot))
        (error "This slot is no longer available"))
      (edit-object-slot session object definition action source delta))))

(defun restore-channel-slot-locks (object locks)
  (dolist (entry (gethash object locks))
    (setf (slot-value object (car entry)) (cdr entry))))

(defmethod event-emit :before ((event event-note-on) (channel channel))
  (when *session*
    (restore-channel-slot-locks channel (session-slot-locks *session*))))

(defmethod player-tick :after ((player player))
  ;; Restore after song events and channel ticks, before this block is rendered.
  (when (and *session* (eq player (session-player *session*)))
    (let ((locks (session-slot-locks *session*)))
      (unless (zerop (hash-table-count locks))
        (loop for object across (player-channels player) do
          (restore-channel-slot-locks object locks))))))

(defun vector-label (events)
  (let ((cells (make-array (length events))))
    (loop for event across events for index from 0
          for slots = (slot-names event)
          for channel-slot = (find "CHANNEL" slots :key #'symbol-name :test #'string=)
          for channel = (and channel-slot (read-slot event channel-slot)) do
            (setf (aref cells index)
                  (vector (if (typep channel '(integer 0)) channel index)
                          (with-output-to-string (out)
                            (loop for slot in slots
                                  for value = (read-slot event slot)
                                  when (numberp value) do
                                    (format out "~C~4A" (char (symbol-name slot) 0)
                                            (display-slot-number value)))))))
    cells))

(defun event-label (event)
  (cond ((null event) "")
        ((vectorp event) (vector-label event))
        (t (let* ((type (class-name (class-of event)))
                  (name (symbol-name type))
                  (suffix (- (length name) 5))
                  (prefix (search "EVENT-" name)))
             (cond ((and (>= suffix 0) (string= "EVENT" name :start2 suffix)
                         (find-symbol "EVENT" (symbol-package type))
                         (slot-exists-p event (find-symbol "EVENT" (symbol-package type))))
                    (event-label (read-slot event (find-symbol "EVENT" (symbol-package type)))))
                   (prefix (string-upcase (subseq name (+ prefix 6))))
                   (t (string-upcase name)))))))

(defun visible-channels (player)
  (loop for channel across (player-channels player) for index from 0
        when (and channel (closynth::channel-valid-p channel)) collect index))

(defun map-tracks (function session)
  (loop for view across (session-track-views session) for index from 0
        when view do (funcall function (track-view-track view) view index)))

(defun refresh-track-views (session)
  (let* ((tracks (player-tracks (session-player session)))
         (views (session-track-views session))
         (changed (/= (length tracks) (length views))))
    (when changed
      (setf views (replace (make-array (length tracks) :initial-element nil) views)
            (session-track-views session) views))
    (loop for track across tracks for view across views for index from 0
          unless (eq track (and view (track-view-track view))) do
            (setf (aref views index) (when track (make-track-view :track track))
                  changed t))
    (when changed
      (setf (session-frozen-tracks session)
            (loop for view across views for index from 0 when view collect index)))))

(defun refresh-tracks (session)
  (refresh-track-views session)
  (map-tracks
   (lambda (track view index)
     (declare (ignore index))
     (let* ((events (track-events track))
            (position (track-position track))
            (timer (track-timer track))
            (changed (not (eq events (track-view-events view)))))
       (when changed
         (setf (track-view-events view) events
               (track-view-catalog view) nil
               (track-view-array-events-p view) (some #'arrayp events)))
       (when (or changed (/= position (track-view-position view))
                 (> timer (track-view-timer view)))
         (incf (track-view-event-serial view)))
       (when (or changed (/= position (track-view-position view)))
         (setf (track-view-position view) position (track-view-preview view) -1
               (track-view-duration view) timer))
       (when (> timer (track-view-timer view))
         (setf (track-view-duration view) timer))
       (setf (track-view-timer view) timer)))
   session))

(defun install-player (session player)
  (let* ((storage (map 'vector (lambda (ear) (audio-source-coerce ear 'f32-pcm-source))
                       (player-source player)))
         (left (pcm-source-sample-data (aref storage 0)))
         (right (pcm-source-sample-data (aref storage 1))))
    (setf (session-player session) player
          (session-storage session) storage
          (session-left session) left (session-right session) right
          (session-frame-size session) (length left)
          (session-frozen-tracks session) nil
          (session-track-views session) #()
          (session-channel-class session) nil
          (session-channel-slots session) nil
          (session-channel-fields session) #())
    (clrhash (session-disabled session))
    (clrhash (session-slot-objects session))
    (clrhash (session-slot-locks session))
    (reset-scope)
    (refresh-tracks session)))

(defun resolve-inputs (files)
  (let (libraries songs)
    (dotimes (index (js:get files "length"))
      (let* ((file (js:get files index))
             (backend (closynth-cli.backends:detect-backend (js:get file "name"))))
        (if backend (push (cons backend file) libraries) (push file songs))))
    (unless libraries
      (error "No recognized backend input. Choose a supported library."))
    (when (and songs (rest libraries))
      (error "Multiple music libraries cannot be mixed with song files. Add them separately."))
    (values (nreverse libraries) (nreverse songs))))

(defun file-octets (file)
  (js:to-octets (js:get file "bytes")))

(defun file-song (library file)
  (make-song :id (incf (library-next-song library))
             :name (js:get file "name") :value (file-octets file)))

(defun library-info (id library)
  (js:object "id" id "name" (library-name library)
             "songs" (map 'vector (lambda (song)
                                    (js:object "id" (song-id song) "name" (song-name song)))
                          (library-songs library))))

(defun find-library (id)
  (or (gethash id *libraries*) (error "Music library no longer exists")))

(defun load-library (backend file files)
  (let* ((name (js:get file "name"))
         (package (find-package (format nil "CLOSYNTH.~A" backend)))
         (symbol (and package (find-symbol (format nil "~A-PLAYER-CONSTRUCTOR" backend) package))))
    ;; MAKE-PLAYER calls this factory and immediately invokes its closure.
    ;; Load independently so libraries without a usable default song can be added.
    (unless (and symbol (fboundp symbol)) (error "Backend ~A is unavailable" backend))
    (multiple-value-bind (constructor discovered) (funcall symbol (file-octets file))
      (let ((library (make-library :name name :constructor constructor)))
        (setf (library-songs library)
              (if files
                  (mapcar (lambda (file) (file-song library file)) files)
                  (mapcar (lambda (value)
                            (make-song :id (incf (library-next-song library))
                                       :name (song-label value) :value value))
                          discovered)))
        library))))

(defun add-libraries (files options)
  (multiple-value-bind (inputs songs) (resolve-inputs files)
    (let ((settings (read-settings options)) loaded errors)
      (with-build-settings (settings)
        (loop for (backend . file) in inputs do
          (handler-case
              (let* ((library (load-library backend file songs))
                     (id (incf *next-library*)))
                (push (library-info id library) loaded)
                (setf (gethash id *libraries*) library))
            (error (condition)
              (push (format nil "~A: ~A" (js:get file "name") condition) errors)))))
      (js:object "libraries" (coerce (nreverse loaded) 'vector)
                 "errors" (coerce (nreverse errors) 'vector)))))

(defun append-song-files (id files)
  (let ((library (find-library id)))
    (setf (library-songs library)
          (nconc (library-songs library)
                 (loop for index below (js:get files "length")
                       collect (file-song library (js:get files index)))))
    (library-info id library)))

(defun read-song-expression (source)
  (with-standard-io-syntax
    (let ((*read-eval* nil)
          (*package* (find-package :closynth-web))
          (end-of-input (gensym)))
      (multiple-value-bind (value end) (read-from-string source nil end-of-input)
        (when (eq value end-of-input) (error "Enter a Lisp song expression"))
        (unless (eq (read-from-string source nil end-of-input :start end) end-of-input)
          (error "Enter one Lisp expression; wrap multiple songs in a list"))
        (let ((songs (alexandria:ensure-list value)))
          (unless (list-length songs) (error "Expected a non-circular list of songs"))
          songs)))))

(defun append-song-expression (id source)
  (let* ((library (find-library id))
         (*print-circle* t)
         (songs (mapcar (lambda (value)
                          (make-song :id (incf (library-next-song library))
                                     :name (song-label value) :value value))
                        (read-song-expression source))))
    (setf (library-songs library) (nconc (library-songs library) songs))
    (library-info id library)))

(defun remove-library (id)
  (remhash id *libraries*)
  nil)

(defun remove-song (id song-id)
  (let ((library (find-library id)))
    (setf (library-songs library) (delete song-id (library-songs library) :key #'song-id))
    (library-info id library)))

(defun build-song (library song settings)
  (with-build-settings (settings)
    (let ((constructor (library-constructor library)))
      (if song (funcall constructor :song (song-value song)) (funcall constructor)))))

(defun select-song (id song-id options)
  (let* ((library (find-library id))
         (song (if (minusp song-id) (first (library-songs library))
                   (or (find song-id (library-songs library) :key #'song-id)
                       (error "Song no longer exists"))))
         (settings (read-settings options))
         (player (build-song library song settings))
         (session (or *session* (make-session))))
    (unless (and (eq library (session-library session)) (eq song (session-song session)))
      (setf (session-event-errors session) (make-event-errors)))
    (setf (session-library session) library
          (session-song session) song
          (session-settings session) settings)
    (install-player session player)
    (setf *session* session)
    (js:object "song" (if song (song-id song) -1) "frameSize" (session-frame-size session))))

(defun reset-song ()
  (let ((session *session*))
    (install-player session (build-song (session-library session) (session-song session)
                                        (session-settings session))))
  nil)

(defun clear-player ()
  (setf *session* nil)
  (reset-scope)
  nil)

(defun resamplers ()
  (coerce (cons "auto" (closynth-cli:cli-resampler-classes)) 'vector))

(defun event-error-count ()
  (length (session-event-errors *session*)))

(defun event-error-messages (start)
  (let* ((errors (session-event-errors *session*))
         (messages (make-array (- (length errors) start))))
    (loop for i from start below (length errors) for j from 0 do
      (setf (aref messages j) (princ-to-string (aref errors i))))
    (js:to-js messages)))

(defun clear-event-errors ()
  (setf (session-event-errors *session*) (make-event-errors))
  nil)

(defun configure (object)
  (let* ((session *session*) (new (read-settings object))
         (rate (settings-rate new))
         (size (render-buffer-size rate (settings-render-interval new))))
    (unless (= size (session-frame-size session))
      (let ((left (make-array size :element-type 'single-float :initial-element 0.0))
            (right (make-array size :element-type 'single-float :initial-element 0.0)))
        (loop for storage across (session-storage session) for data in (list left right) do
          (setf (pcm-source-sample-data storage) data
                (pcm-source-sample-start storage) 0 (pcm-source-sample-end storage) size))
        (setf (session-left session) left (session-right session) right
              (session-frame-size session) size)))
    (unless (= rate (settings-rate (session-settings session))) (reset-scope))
    (setf (session-settings session) new)
    size))

(defun enter-synth ()
  (loop for channel across (player-channels (session-player *session*)) when channel do
    (map nil #'voice-release (channel-voices channel)))
  nil)

(defun note-on (index key velocity)
  (with-live-settings (*session*)
    (let* ((player (session-player *session*))
           (*bpm* (player-bpm player))
           (channel (aref (player-channels player) index))
           (event (make-event-note-on :key key :velocity (float velocity 1.0))))
      (declare (dynamic-extent event))
      (if (event-emit event channel) t :false))))

(defun note-off (index key)
  (let ((event (make-event-note-off :key key)))
    (declare (dynamic-extent event))
    (event-emit event (aref (player-channels (session-player *session*)) index)))
  nil)

(defun set-channel (action index)
  (let ((disabled (session-disabled *session*)) (indices (visible-channels (session-player *session*))))
    (flet ((toggle (i) (if (gethash i disabled) (remhash i disabled) (setf (gethash i disabled) t))))
      (cond ((string= action "invert") (map nil #'toggle indices))
            ((not (member index indices)) (error "Invalid channel ~A" index))
            ((string= action "mute") (toggle index))
            ((string= action "solo")
             (if (and (not (gethash index disabled)) (= (hash-table-count disabled) (1- (length indices))))
                 (clrhash disabled)
                 (dolist (i indices)
                   (if (= i index) (remhash i disabled) (setf (gethash i disabled) t)))))
            (t (error "Unknown channel action ~A" action)))))
  nil)

(defun channel-mutes ()
  (js:to-js (coerce (alexandria:hash-table-keys (session-disabled *session*)) 'vector)))

(defun set-channel-mutes (indices)
  (let ((disabled (session-disabled *session*)))
    (clrhash disabled)
    (dotimes (i (js:get indices "length"))
      (setf (gethash (js:get indices i) disabled) t)))
  nil)

(defun emit-track-event (session events position)
  (let* ((player (session-player session)) (event (aref events position)))
    (with-live-settings (session)
      (let ((*bpm* (player-bpm player)))
        (unwind-protect
             (event-emit (setf (aref events position)
                               (etypecase event
                                 (structure-object (copy-structure event))
                                 (vector (copy-seq event)))) player)
          (setf (aref events position) event))))))

(defun step-track (index delta emit)
  (let* ((session *session*) (player (session-player session))
         (track (aref (player-tracks player) index)) (events (track-events track))
         (last (1- (length events))))
    (setf (track-timer track) 0)
    (when (>= last 0)
      (let ((from (min last (max 0 (track-position track)))))
        (setf (track-position track) from)
        (when emit (emit-track-event session events from))
        (when (and (eq events (track-events track)) (= from (track-position track)))
          (setf (track-position track) (min last (max 0 (+ from delta)))))))
    (refresh-tracks session))
  nil)

(defun jump-track (index position emit)
  (let* ((session *session*)
         (track (aref (player-tracks (session-player session)) index))
         (events (track-events track)))
    (when (< -1 position (length events))
      (setf (track-timer track) 0
            (track-position track) position)
      (when emit (emit-track-event session events position))
      ;; Re-selecting the current event also cancels its outstanding wait.
      (incf (track-view-event-serial (aref (session-track-views session) index)))
      (refresh-tracks session)))
  nil)

(defun close-track (index)
  (let* ((session *session*)
         (track (aref (player-tracks (session-player session)) index)))
    (setf (track-position track) (length (track-events track))
          (track-timer track) 0)
    (refresh-tracks session))
  nil)

(defun track-state (view index preview)
  (let* ((events (track-view-events view)) (position (track-view-position view))
         (total (length events)) (timer (track-view-timer view)) (duration (track-view-duration view)))
    (when (and (minusp preview) (not (track-view-catalog view)))
      (setf (track-view-catalog view) (js:to-js (map 'vector #'event-label events))))
    (when (and (not (minusp preview)) (/= preview (track-view-preview view)))
      (let ((rows (make-array (1+ preview) :initial-element "")))
        (loop for i below (length rows) for pos from (max 0 position) while (< pos total) do
          (setf (aref rows i) (event-label (aref events pos))))
        (setf (track-view-rows view) (js:to-js rows) (track-view-preview view) preview)))
    (js:object "index" index "position" position "total" total
               "eventSerial" (track-view-event-serial view)
               "arrayEvents" (if (track-view-array-events-p view) t :false)
               "rows" (if (minusp preview) (track-view-catalog view) (track-view-rows view))
               "remaining" (cond ((or (< position 0) (>= position total) (vectorp (aref events position))) 0)
                                 ((plusp duration) (max 0 (min 1 (/ timer duration))))
                                 ((plusp timer) 1) (t 0)))))

(defun refresh-channel-fields (session channel)
  (let ((class (and channel (class-of channel))))
    (unless (eq class (session-channel-class session))
      (let ((slots (channel-slots channel)))
        (setf (session-channel-class session) class
              (session-channel-slots session) slots
              (session-channel-fields session)
              (map 'vector (lambda (slot) (string-downcase (symbol-name slot))) slots))))))

(defun snapshot (preview)
  (let* ((session *session*) (player (session-player session)) (voices 0)
         (indices (visible-channels player))
         (channel-vector (player-channels player))
         (slots (progn
                  (refresh-channel-fields session (when indices (aref channel-vector (first indices))))
                  (session-channel-slots session)))
         (channels
           (map 'vector
                (lambda (index)
                  (let* ((channel (aref channel-vector index))
                         (keys (vector 0 0 0 0)) (count 0))
                    (loop for voice across (channel-voices channel)
                          when (and voice (not (voice-dead-p voice))) do
                            (incf count)
                            (when (plusp (voice-volume voice))
                              (let ((key (voice-key voice)))
                                (when (and (integerp key) (<= 0 key 127))
                                  (let ((word (ash key -5)))
                                    (setf (aref keys word) (logior (aref keys word) (ash 1 (logand key 31)))))))))
                    (incf voices count)
                    (js:object "index" index "objectId" (slot-object-id session channel)
                               "enabled" (if (gethash index (session-disabled session)) :false t)
                               "voiceCount" count "keys" keys
                               "fields" (map 'vector
                                             (lambda (slot)
                                               (if (and (slot-exists-p channel slot) (slot-boundp channel slot))
                                                   (let ((value (slot-value channel slot)))
                                                     (typecase value
                                                       (real (display-slot-number value))
                                                       (symbol (if (symbol-package value)
                                                                   (string-downcase (symbol-name value))
                                                                   :null))
                                                       (t :null)))
                                                   :null))
                                             slots))))
                indices))
         (tracks nil))
    (map-tracks (lambda (track view index) (declare (ignore track)) (push (track-state view index preview) tracks)) session)
    (js:object "bpm" (player-bpm player) "liveVoices" voices
               "channelFields" (session-channel-fields session) "channels" channels
               "tracks" (coerce (nreverse tracks) 'vector))))

(defun waveforms (mode width)
  (with-live-settings (*session*)
    (pack-waveforms (session-player *session*) mode width)))

(defun render-into (pcm synth &optional keep-alive (capture 0))
  (let* ((session *session*) (player (session-player session)))
    (with-live-settings (session synth)
      (player-tick player)
      (render-with-scope player capture)
      (refresh-tracks session)
      (let ((left (session-left session)) (right (session-right session)))
        (loop for i below (session-frame-size session) for j from 0 by 2 do
          (js:set pcm j (aref left i))
          (js:set pcm (1+ j) (aref right i))))
      (if (and (not synth) (not keep-alive) (player-end-p player)) t :false))))

(defun backend-formats ()
  (let ((groups (make-hash-table :test 'equal))
        (prefix "CLOSYNTH."))
    (dolist (package (list-all-packages))
      (let ((name (package-name package)))
        (when (alexandria:starts-with-subseq prefix name)
          (let* ((suffix (subseq name (length prefix)))
                 (backend (intern suffix :keyword))
                 (entries (remove-if-not (lambda (entry) (eq (cdr entry) backend))
                                         closynth-cli.backends:+backend-extensions+)))
            (when entries
              (let ((group (subseq suffix 0 (position #\. suffix))))
                (dolist (entry entries)
                  (pushnew (car entry) (gethash group groups) :test #'string=))))))))
    (map 'vector (lambda (group)
                   (js:object "name" group "extensions" (coerce (sort (gethash group groups) #'string<) 'vector)))
         (sort (alexandria:hash-table-keys groups) #'string<))))

(js:export "backendFormats" #'backend-formats)
(js:export "addLibraries" #'add-libraries)
(js:export "appendSongFiles" #'append-song-files)
(js:export "appendSongExpression" #'append-song-expression)
(js:export "removeLibrary" #'remove-library)
(js:export "removeSong" #'remove-song)
(js:export "clearPlayer" #'clear-player)
(js:export "resamplers" #'resamplers)
(js:export "selectSong" #'select-song)
(js:export "resetSong" #'reset-song)
(js:export "configure" #'configure)
(js:export "enterSynth" #'enter-synth)
(js:export "setChannel" #'set-channel)
(js:export "channelSlot" #'channel-slot)
(js:export "channelMutes" #'channel-mutes)
(js:export "setChannelMutes" #'set-channel-mutes)
(js:export "noteOn" #'note-on)
(js:export "noteOff" #'note-off)
(js:export "stepTrack" #'step-track)
(js:export "jumpTrack" #'jump-track)
(js:export "closeTrack" #'close-track)
(js:export "snapshot" #'snapshot)
(js:export "eventErrorCount" #'event-error-count)
(js:export "eventErrorMessages" #'event-error-messages)
(js:export "clearEventErrors" #'clear-event-errors)
(js:export "renderInto" #'render-into)
(js:export "waveforms" #'waveforms)
