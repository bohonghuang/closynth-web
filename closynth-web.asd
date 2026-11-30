(asdf:defsystem #:closynth-web
  :depends-on (#:closynth-cli.backends #:closynth-cli.base #:closer-mop)
  :serial t
  :components ((:file "lisp/bridge")))
