(require "ASDF")
(require "QUICKLISP")
(asdf:initialize-source-registry
 `(:source-registry (:tree ,(uiop:pathname-parent-directory-pathname (uiop:getcwd)))
   :inherit-configuration))
