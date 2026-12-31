(asdf:defsystem #:closynth-web
  :depends-on (#:closynth-cli.backends #:closynth-cli.base #:closer-mop)
  :serial t
  :components ((:file "lisp/package") (:file "lisp/scope-trigger") (:file "lisp/waveforms") (:file "lisp/bridge")
               (:file "lisp/instrument-source") (:file "lisp/instrument-inspector")))
