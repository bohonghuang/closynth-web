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

(format t "Scope trigger tests passed.~%")
