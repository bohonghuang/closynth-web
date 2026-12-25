(in-package #:closynth-web)

(deftype samples () '(simple-array single-float (*)))

(declaim (inline scope-sample scope-edge-p))

(defun scope-sample (data mask index)
  (declare (type samples data) (type fixnum mask index))
  (aref data (logand index mask)))

(defun scope-edge-p (before after level rising)
  (declare (type single-float before after level))
  (if rising (and (< before level) (>= after level))
      (and (> before level) (<= after level))))

(defun scope-lag-error (data mask head size lag center)
  (declare (optimize (speed 3)) (type samples data)
           (type fixnum mask head size lag) (type single-float center))
  (let ((stride (ceiling size 64)) (error-sum 0.0) (energy 0.0))
    (declare (type fixnum stride) (type single-float error-sum energy))
    ;; Bound the number of probes per lag; stagger them so a short period
    ;; cannot hide between regularly spaced samples.
    (loop for base of-type fixnum downfrom (- head stride) to (- head size) by stride
          for offset of-type fixnum = 0 then (if (= (1+ offset) stride) 0 (1+ offset))
          for i of-type fixnum = (+ base offset)
          for a of-type single-float = (- (scope-sample data mask i) center)
          for b of-type single-float = (- (scope-sample data mask (- i lag)) center)
          for delta of-type single-float = (- a b) do
            (incf error-sum (* delta delta))
            (incf energy (+ (* a a) (* b b))))
    ;; 1 minus normalized autocorrelation (with a common DC reference).
    (if (plusp energy) (/ error-sum energy) 1.0)))

(defun scope-period (data mask head earliest edge level center rising)
  (declare (optimize (speed 3)) (type samples data)
           (type fixnum mask head earliest edge) (type single-float level center))
  (let* ((size (floor (- head earliest) 2))
         (lower (max earliest (- edge size 1)))
         (after (scope-sample data mask (1- edge)))
         (best-error 0.10)
         (period 0))
    (declare (type fixnum size lower period) (type single-float after best-error))
    ;; Only compare lags that could align two like edges, shortest first.
    ;; Require room for two repeats, and reject weak matches instead of
    ;; aligning unrelated edges in a transient or noisy trace.
    (loop for i of-type fixnum downfrom (1- edge) above lower
          for before of-type single-float = (scope-sample data mask (1- i)) do
            (when (scope-edge-p before after level rising)
              (let* ((lag (- edge i))
                     (error (scope-lag-error data mask head size lag center)))
                (declare (type fixnum lag) (type single-float error))
                (when (< error best-error)
                  (setf period lag best-error error)
                  ;; Do not prefer a longer multiple for marginally better agreement.
                  (when (< error 0.015) (return)))))
            (setf after before))
    period))

(defun scope-phase-start (data mask earliest edge period count level rising)
  (declare (optimize (speed 3)) (type samples data)
           (type fixnum mask earliest edge period count) (type single-float level))
  (let* ((radius (min count (max 1 (round period 4))))
         (lower (max (- edge period) (+ earliest radius)))
         (contrast 0.0d0)
         (best-contrast most-negative-double-float)
         (start edge)
         (after (scope-sample data mask edge)))
    (declare (type fixnum radius lower start) (type double-float contrast best-contrast)
             (type single-float after))
    ;; Compare quarter-period shoulders: a half-period sum can cancel the
    ;; even harmonics that distinguish lobes. Weight the visible side more.
    (loop for i of-type fixnum from edge below (+ edge radius) do
      (incf contrast (- (* 2d0 (scope-sample data mask i))
                        (scope-sample data mask (- i radius)))))
    (loop for i of-type fixnum downfrom edge above lower
          for before of-type single-float = (scope-sample data mask (1- i)) do
            (when (scope-edge-p before after level rising)
              (let ((score (if rising contrast (- contrast))))
                (when (> score best-contrast)
                  (setf start i best-contrast score))))
            (incf contrast (- (* 3d0 before)
                              (* 2d0 (scope-sample data mask (+ i radius -1)))
                              (scope-sample data mask (- i radius 1))))
            (setf after before))
    start))

(defun scope-trigger-start (data head available count rising)
  (declare (optimize (speed 3)) (type samples data) (type fixnum head available count))
  (let* ((mask (1- (length data)))
         (latest (- head count))
         (earliest (- head available))
         (lo (scope-sample data mask latest))
         (hi lo)
         (sum lo))
    (declare (type fixnum mask latest earliest) (type single-float lo hi sum))
    (loop for i of-type fixnum from (1+ latest) below head
          for sample of-type single-float = (scope-sample data mask i) do
            (setf lo (min lo sample) hi (max hi sample))
            (incf sum sample))
    (when (= lo hi) (return-from scope-trigger-start latest))
    (let ((level (+ (* 0.5 lo) (* 0.5 hi)))
          (after (scope-sample data mask latest)))
      (declare (type single-float level after))
      (loop for i of-type fixnum downfrom latest above earliest
            for before of-type single-float = (scope-sample data mask (1- i)) do
              (when (scope-edge-p before after level rising)
                (let ((period (scope-period data mask head earliest i level (/ sum count) rising)))
                  (return (if (plusp period)
                              (scope-phase-start data mask earliest i period count level rising)
                              i))))
              (setf after before)
            finally (return latest)))))
