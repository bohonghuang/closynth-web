(in-package #:closynth-web)

(defun instrument-f32 (samples)
  (let ((data (js:new (js:global "Float32Array") (length samples))))
    (dotimes (i (length samples) data) (js:set data i (aref samples i)))))
