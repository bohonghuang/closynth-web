(load "tools/clysm-setup.lisp")
(asdf:load-system :closynth-web)

(assert (not (find-package :clingon)))
(dolist (system '("closynth.agb" "closynth.nitro" "closynth.citrus" "closynth.midi"
                  "closynth.tracker.xm" "closynth.tracker.s3m"))
  (assert (asdf:component-loaded-p system)))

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
