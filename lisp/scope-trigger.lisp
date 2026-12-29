(in-package #:closynth-web)

(deftype samples () '(simple-array single-float (*)))

(defconstant +scope-repeat-error+ 0.075)
(defconstant +scope-max-lag-probes+ 128)

(declaim (inline scope-sample scope-edge-p scope-range))

(defun scope-sample (data mask index)
  (declare (type samples data) (type fixnum mask index))
  (aref data (logand index mask)))

(defun scope-edge-p (before after level rising)
  (declare (type single-float before after level))
  (if rising (and (< before level) (>= after level))
      (and (> before level) (<= after level))))

(defun scope-lag-match (data mask head size stride lag center error-limit)
  (declare (optimize (speed 3)) (type samples data)
           (type fixnum mask head size stride lag) (type single-float center)
           (type double-float error-limit))
  (let ((error-sum 0.0) (energy 0.0)
        (local-probes (if (<= (* 8 stride) lag (floor size 2)) (floor lag stride) 0))
        (local-match nil))
    (declare (type single-float error-sum energy) (type fixnum local-probes))
    ;; Bound the number of probes per lag; stagger them so a short period
    ;; cannot hide between regularly spaced samples.
    (loop for base of-type fixnum downfrom (- head stride) to (- head size) by stride
          for probe of-type fixnum from 1
          for offset of-type fixnum = 0 then (if (= (1+ offset) stride) 0 (1+ offset))
          for i of-type fixnum = (+ base offset)
          for a of-type single-float = (- (scope-sample data mask i) center)
          for b of-type single-float = (- (scope-sample data mask (- i lag)) center)
          for delta of-type single-float = (- a b) do
            (incf error-sum (* delta delta))
            (incf energy (+ (* a a) (* b b)))
            ;; The newest cycle can match even when older PCM has a different pitch.
            (when (= probe local-probes)
              (setf local-match (and (plusp energy) (< error-sum (* 0.04 energy)))))
            (when (and (>= probe local-probes) (zerop (logand probe 15)) (> error-sum error-limit))
              (return-from scope-lag-match (values nil local-match))))
    (values (and (plusp energy) (< (/ error-sum energy) +scope-repeat-error+)) local-match)))

(defun scope-range (data mask start end)
  (declare (optimize (speed 3)) (type samples data) (type fixnum mask start end))
  (let* ((lo (scope-sample data mask start)) (hi lo))
    (declare (type single-float lo hi))
    (loop for i of-type fixnum from (1+ start) below end
          for sample of-type single-float = (scope-sample data mask i) do
            (setf lo (min lo sample) hi (max hi sample)))
    (values lo hi)))

(defun scope-level (data mask start end &optional polarity)
  (declare (optimize (speed 3)) (type samples data) (type fixnum mask start end))
  (multiple-value-bind (lo hi) (scope-range data mask start end)
    (declare (type single-float lo hi))
    (values (case polarity
              (:rising (+ (* 0.25 lo) (* 0.75 hi)))
              (:falling (+ (* 0.75 lo) (* 0.25 hi)))
              (otherwise (+ (* 0.5 lo) (* 0.5 hi))))
            (/= lo hi))))

(defun scope-latest-edge (data mask latest earliest level rising)
  (declare (optimize (speed 3)) (type samples data)
           (type fixnum mask latest earliest) (type single-float level))
  (loop with after of-type single-float = (scope-sample data mask latest)
        for i of-type fixnum downfrom latest above earliest
        for before of-type single-float = (scope-sample data mask (1- i))
        when (scope-edge-p before after level rising) return i
        do (setf after before)))

(defun scope-period-edge (data mask head size level rising)
  (declare (optimize (speed 3)) (type samples data)
           (type fixnum mask head size) (type single-float level))
  (let ((edge nil) (strength 0.0) (after (scope-sample data mask (1- head))))
    (declare (type single-float strength after))
    ;; A shallow crossing can disappear between two sample grids. Use a
    ;; more distinct edge from the recent history to propose repeat lags.
    (loop for i of-type fixnum downfrom (1- head) above (- head size)
          for before of-type single-float = (scope-sample data mask (1- i)) do
            (when (scope-edge-p before after level rising)
              (let ((delta (abs (- after before))))
                (when (> delta strength) (setf edge i strength delta))))
            (setf after before))
    edge))

(defun scope-lag-error-limit (data mask head size level)
  (declare (optimize (speed 3)) (type samples data)
           (type fixnum mask head size) (type single-float level))
  (multiple-value-bind (lo hi) (scope-range data mask (- head (* 2 size)) head)
    (declare (type single-float lo hi))
    ;; Each probe adds at most 2*peak^2 to the denominator. If the
    ;; partial numerator already exceeds this bound times the acceptance
    ;; threshold, the rest of the probes cannot make the lag acceptable.
    ;; Round the bound up generously for the single-float accumulators.
    (let ((peak (float (max (- hi level) (- level lo)) 1.0d0)))
      (max 1.0d-30 (* 2.02d0 +scope-max-lag-probes+ +scope-repeat-error+ peak peak)))))

(defun scope-period (data mask head size earliest edge level rising)
  (declare (optimize (speed 3)) (type samples data)
           (type fixnum mask head size earliest edge) (type single-float level))
  (let ((lower (max earliest (- edge size 1)))
        (stride (ceiling size +scope-max-lag-probes+))
        (after (scope-sample data mask (1- edge)))
        (checked-through 0)
        (candidates 0)
        (error-limit most-positive-double-float)
        (local-period nil))
    (declare (type fixnum lower stride checked-through candidates) (type single-float after)
             (type double-float error-limit))
    (flet ((match (lag)
             (declare (type fixnum lag))
             (multiple-value-bind (full local)
                 (scope-lag-match data mask head size stride lag level error-limit)
               (when (and local (null local-period)) (setf local-period lag))
               full)))
      ;; Prefer full-history agreement; keep the first credible local repeat as fallback.
      (loop for i of-type fixnum downfrom (1- edge) above lower
          for before of-type single-float = (scope-sample data mask (1- i)) do
            (when (scope-edge-p before after level rising)
              (let ((lag (- edge i)))
                (declare (type fixnum lag))
                ;; Don't pay for scanning the bounds on easily locked traces.
                (when (= (incf candidates) 5)
                  (setf error-limit (scope-lag-error-limit data mask head size level)))
                (when (match lag)
                  (return lag))
                ;; Like edges cannot be adjacent. Only the lower neighbor
                ;; may have been tested at the preceding edge's upper neighbor.
                (let ((previous (1- lag)) (next (1+ lag)))
                  (declare (type fixnum previous next))
                  (when (and (> previous checked-through) (match previous))
                    (return previous))
                  (when (< lag size)
                    (when (match next)
                      (return next))
                    (setf checked-through next)))))
            (setf after before)
            finally (return local-period)))))

(defun scope-phase-start (data mask earliest latest period count level rising)
  (declare (optimize (speed 3)) (type samples data)
           (type fixnum mask earliest latest period count) (type single-float level))
  (let* ((end (+ latest count))
         (latest (max earliest (min latest (- end period))))
         (lower (max (- latest period 1) earliest))
        (direction (if rising 1.0d0 -1.0d0))
        (area 0.0d0)
        (best-area -1.0d0)
        (start nil))
    (declare (type fixnum lower) (type double-float direction area best-area))
    (flet ((height (i)
             (declare (type fixnum i))
             (* direction (- (float (scope-sample data mask i) 1.0d0) level))))
      ;; Reserve room for a complete lobe even if the display is shorter than a cycle.
      (loop for i of-type fixnum from latest below end
            for h of-type double-float = (height i) while (>= h 0.0d0) do (incf area h))
      (loop for i of-type fixnum downfrom latest above lower
            for after of-type double-float = (height latest) then before
            for before of-type double-float = (height (1- i)) do
              (cond ((>= before 0.0d0) (incf area before))
                    (t (when (>= after 0.0d0)
                         ;; One sample of area jitter should not outrank a distinct edge.
                         (let ((score (+ area (* 2.0d0 (- after before)))))
                           (when (> score best-area) (setf start i best-area score))))
                       (setf area 0.0d0)))))
    start))

(defun scope-trigger-start (data head available count rising)
  (declare (optimize (speed 3)) (type samples data) (type fixnum head available count))
  (let* ((mask (1- (length data)))
         (latest (- head count))
         (earliest (- head available))
         (size (floor available 2)))
    (declare (type fixnum mask latest earliest size))
    (when (= latest earliest) (return-from scope-trigger-start latest))
    (multiple-value-bind (level varying) (scope-level data mask (- head size) head)
      (let* ((edge (and varying (or (scope-period-edge data mask head (max 2 (floor size 4)) level rising)
                                   (scope-period-edge data mask head size level rising))))
             (period (and edge (scope-period data mask head size earliest edge level rising))))
        (or (when period
              ;; Include the endpoint when the fractional repeat rounds down.
              ;; Favor the triggered side to avoid merging lobes at shallow crossings.
              (scope-phase-start data mask earliest latest period count
                                 (scope-level data mask (- head period 1) head
                                              (if rising :rising :falling))
                                 rising))
            (multiple-value-bind (visible-level visible-varying) (scope-level data mask latest head)
              (when visible-varying (scope-latest-edge data mask latest earliest visible-level rising)))
            latest)))))
