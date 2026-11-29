;; Clysm 0.1.913 emits SBCL spellings for infinity in FASLs.
#+clysm
(eval-when (:compile-toplevel :load-toplevel :execute)
  (when (and (not (find-package "SB-EXT"))
             (search "SB-EXT:" (prin1-to-string (clysm-sys::%make-double-from-parts 0 #x7ff 0 0))))
    (let ((package (make-package "SB-EXT" :use nil)))
      (dolist (precision '("SINGLE" "DOUBLE"))
        (dolist (sign '(0 1))
          (let* ((name (format nil "~A-FLOAT-~A-INFINITY" precision
                               (if (zerop sign) "POSITIVE" "NEGATIVE")))
                 (symbol (intern name package))
                 (value (clysm-sys::%make-double-from-parts sign #x7ff 0 0)))
            (export symbol package)
            (set symbol (if (string= precision "SINGLE")
                            (clysm-sys::%double-to-single value)
                            value))))))))

(asdf:defsystem #:closynth-web
  :depends-on (#:closynth-cli.backends #:closynth-cli.base #:closer-mop)
  :serial t
  :components ((:file "lisp/bridge")))
