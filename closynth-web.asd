(asdf:defsystem #:closynth-web
  :depends-on (#:closynth.agb)
  :serial t
  :components ((:module "shared-cli"
                :pathname "../closynth/"
                :components ((:file "cli")))
               (:file "lisp/bridge")))
