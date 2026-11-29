# Printed infinity cannot be read back

Clysm 0.1.913, in a fresh process:

```sh
clysm eval '(let ((text (prin1-to-string (clysm-sys::%make-double-from-parts 0 #x7ff 0 0)))) (format t "~A~%" text) (read-from-string text))'
```

Actual: prints `#.SB-EXT:DOUBLE-FLOAT-POSITIVE-INFINITY`, then fails with `package SB-EXT not found`. This also prevents loading FASLs containing the literal.

Expected: the printed representation should read back as positive double-float infinity in Clysm without requiring an absent package.