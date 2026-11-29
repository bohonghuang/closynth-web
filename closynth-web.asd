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

;; Clysm 0.1.913 rescans every suffix of a quoted list during WASM emission.
;; Emit only the affected encoding tables as text and read them at startup.
;; Remove once Clysm no longer rescans the tails.
#+clysm
(defmethod asdf/lisp-action:call-with-around-compile-hook :around ((component asdf:cl-source-file) thunk)
  (declare (ignore thunk))
  (let ((system (asdf:component-name (asdf:component-system component)))
        (file (pathname-name (asdf:component-pathname component))))
    (if (or (and (string= system "flexi-streams") (string= file "enc-cn-tbl"))
            (and (string= system "babel") (member file '("jpn-table" "gbk-map") :test #'string=)))
        (let ((quote-reader (get-macro-character #\'))
              (*readtable* (copy-readtable)))
          (set-macro-character
           #\' (lambda (stream char)
                 (let* ((form (funcall quote-reader stream char))
                        (data (and (consp form) (second form))))
                   (if (and (not *read-suppress*) (consp data)
                            (loop for tail = data then (cdr tail)
                                  while (consp tail)
                                  always (let ((item (car tail)))
                                           (or (integerp item)
                                               (and (consp item) (consp (cdr item))
                                                    (null (cddr item))
                                                    (integerp (car item)) (integerp (cadr item))))))
                            (> (length data) 256))
                       (with-standard-io-syntax
                         `(with-standard-io-syntax
                            (read-from-string ,(prin1-to-string data))))
                       form))))
          (call-next-method))
        (call-next-method))))

(asdf:defsystem #:closynth-web
  :depends-on (#:closynth-cli.backends #:closynth-cli.base #:closer-mop)
  :serial t
  :components ((:file "lisp/bridge")))
