(load "tools/clysm-setup.lisp")
(asdf:load-system :closynth-web)

(assert (not (find-package :clingon)))
(assert (asdf:component-loaded-p "closynth-cli.backends"))

(loop for (single sign) in (list (list float-features:short-float-positive-infinity 0)
                                (list float-features:short-float-negative-infinity 1)
                                (list float-features:single-float-positive-infinity 0)
                                (list float-features:single-float-negative-infinity 1))
      do (assert (clysm-sys::%single-infinite-p single))
         (assert (= sign (clysm-sys::%double-sign (float single 1.0d0)))))
(loop for (double sign) in (list (list float-features:double-float-positive-infinity 0)
                                (list float-features:double-float-negative-infinity 1)
                                (list float-features:long-float-positive-infinity 0)
                                (list float-features:long-float-negative-infinity 1))
      do (assert (= #x7ff (clysm-sys::%double-exponent double)))
         (assert (zerop (clysm-sys::%double-mant-hi double)))
         (assert (zerop (clysm-sys::%double-mant-lo double)))
         (assert (= sign (clysm-sys::%double-sign double))))


(dolist (infinity (list float-features:single-float-positive-infinity
                        float-features:single-float-negative-infinity
                        float-features:double-float-positive-infinity
                        float-features:double-float-negative-infinity))
  (assert (eql infinity (read-from-string (prin1-to-string infinity)))))
(let* ((source (closynth:make-resampled-source :resampler (closynth:make-linear-resampler)))
       (voice (closynth:make-resampled-voice :source source))
       (closynth-cli:*resampler-override* (closynth-cli:find-resampler-class "nearest")))
  (assert closynth-cli:*resampler-override*)
  (closynth-cli:apply-resampler-override voice)
  (assert (typep (closynth:resampled-source-resampler source) 'closynth:nearest-resampler)))
(format t "Clysm infinities and nearest override passed.~%")

(loop for (value expected) in (list (list most-positive-fixnum "∞")
                                     (list most-negative-fixnum "-∞")
                                     (list most-positive-single-float "∞")
                                     (list most-negative-single-float "-∞")
                                     (list (1- most-positive-fixnum) (1- most-positive-fixnum))
                                     '(0.5 "0.50") '(12.346 "12.35") '(-1.0d0 "-1.00")
                                     '(1/438 "0.00") '(1/3 "0.33") '(-2/3 "-0.67") '(12 12))
      do (assert (equal (closynth-web::display-slot-number value) expected)))
(format t "Slot number display passed.~%")
