;; Run from the repository root: sbcl --script tools/test/scope-trigger.lisp
(defpackage #:closynth-web (:use #:cl))
(load "lisp/scope-trigger.lisp")
(in-package #:closynth-web)

(defun check-trigger (signal available width first-head frames check)
  (let ((ring (make-array 2048 :element-type 'single-float)))
    (loop for head from first-head repeat frames do
      (loop for i from (- head available) below head do
        (setf (aref ring (mod i (length ring))) (funcall signal i)))
      (multiple-value-bind (wrap cursor) (floor head (length ring))
        (dolist (rising '(t nil))
          (let ((start (+ (* wrap (length ring)) (scope-trigger-start ring cursor available width rising))))
            (assert (<= (- head available) start (- head width)))
            (funcall check start head rising)))))))

;; A fractional period with a second harmonic stronger than the fundamental.
;; Crossing the ring boundary must not pick another lobe in either direction.
(let* ((period 83.4d0)
       (phases (make-hash-table)))
  (check-trigger (lambda (i)
                   (let ((phase (* 2 pi (/ i period))))
                     (float (+ (* 0.3d0 (sin phase)) (* 0.7d0 (sin (* 2 phase)))) 1.0)))
                 2048 400 2020 180
                 (lambda (start head rising)
                   (declare (ignore head))
                   (let* ((phase (mod start period))
                          (initial (gethash rising phases phase))
                          (distance (abs (- phase initial))))
                     (assert (< (min distance (- period distance)) 1.1d0))
                     (setf (gethash rising phases) initial)))))

;; A constant trace or a startup trace without spare samples displays the latest PCM.
(flet ((check-latest (start head rising)
         (declare (ignore rising))
         (assert (= start (- head 20)))))
  (check-trigger (constantly 0.25) 64 20 2044 12 #'check-latest)
  (check-trigger (lambda (i) (if (evenp i) 1.0 -1.0)) 20 20 2044 12 #'check-latest))

;; One isolated pulse has no repeat: use the eligible edge, or the latest PCM.
(check-trigger (lambda (i) (if (<= 12 i 15) 1.0 -1.0)) 32 20 33 3
               (lambda (start head rising)
                 (assert (= start (if rising 12 (- head 20))))))

(defun mixed-scope-sample (kind x)
  (flet ((triangle (x) (- 1d0 (* 4d0 (abs (- (mod x 1d0) .5d0)))))
         (square (x) (if (and (<= .25d0 (mod x 1d0)) (< (mod x 1d0) .75d0)) 1d0 -1d0))
         (sine (x) (- (cos (* 2 pi x)))))
    (float (ecase kind
             (:interleaved (let ((y (* 3 x)))
                             (case (floor y)
                               (0 (* .9d0 (triangle y)))
                               (1 (* .8d0 (square y)))
                               (2 (sine (- y 2))))))
             (:sum (+ (* .45d0 (triangle (+ x .10d0)))
                      (* .23d0 (square (+ (* 2 x) .37d0)))
                      (* .32d0 (sine (+ (* 3 x) .62d0))))))
           1.0)))

(defun check-mixed-scope (kind period)
  (let* ((head 23) (count 400) (available 2048) (mask (1- available))
         (ring (make-array available :element-type 'single-float))
         (integral (integerp period))
         (steps (if integral period (ceiling (* 4 period))))
         (phases (make-array 2))
         (references (make-array (list 2 count) :element-type 'single-float))
         (worst 0d0))
    ;; Change only the phase of the input, not the relative phase of its components.
    (dotimes (step steps)
      (let ((shift (if integral step (* step .25d0))))
        (loop for i from (- head available) below head do
          (setf (aref ring (logand i mask))
                (mixed-scope-sample kind (/ (mod (+ i shift) period) (float period 1d0)))))
        (loop for rising in '(t nil) for k from 0 do
          (let* ((start (scope-trigger-start ring head available count rising))
                 (phase (mod (+ start shift) period)))
            (assert (<= (- head available) start (- head count)))
            (if (zerop step)
                (setf (aref phases k) phase)
                (let* ((distance (abs (- phase (aref phases k))))
                       (error (min distance (- period distance))))
                  (setf worst (max worst error))
                  (assert (if integral (zerop error) (<= error 1.1d0)) ()
                          "~A period ~A shift ~A rising ~A: phase ~A vs ~A"
                          kind period shift rising phase (aref phases k))))
            ;; Integer shifts of an integer cycle must reproduce all the PCM.
            (when integral
              (dotimes (i count)
                (let ((sample (aref ring (logand (+ start i) mask))))
                  (if (zerop step) (setf (aref references k i) sample)
                      (assert (= sample (aref references k i)))))))))))
    (format t "~A period ~A: ~A phases per edge, max phase error ~,2F samples.~%"
            kind period steps worst)))

(dolist (kind '(:interleaved :sum))
  (dolist (period '(24 48 96 192 384 600 1008 83.4d0 97.3d0 193.3d0))
    (check-mixed-scope kind period)))

;; The visible note repeats, but the older note in the same ring does not
;; share its period. Moving the sampling phase must not choose another lobe.
(let ((phases (make-hash-table)))
  (check-trigger (lambda (i)
                   (mixed-scope-sample :sum (if (< i 0)
                                                 (/ (mod i 211) 211d0)
                                                 (/ (mod i 128) 128d0))))
                 2048 100 512 128
                 (lambda (start head rising)
                   (declare (ignore head))
                   (let ((phase (mod start 128)))
                     (assert (= phase (gethash rising phases phase)))
                     (setf (gethash rising phases) phase)))))

(format t "Scope trigger tests passed.~%")
