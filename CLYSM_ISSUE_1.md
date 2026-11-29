# `DEFINE-CONDITION` rejects `(NIL)` as a parent list

Clysm 0.1.913:

```sh
clysm eval '(define-condition demo (nil) ())'
```

Result: `There is no class named NIL.`

The [CLHS entry for `DEFINE-CONDITION`](https://www.lispworks.com/documentation/HyperSpec/Body/m_defi_5.htm) requires each parent name to name a condition type. Only an empty parent list (`NIL` or `()`, not `(NIL)`) defaults to `(CONDITION)`. The valid form below returns `T` on the same build, so the rejection above is not a CLHS violation.

```sh
clysm eval '(progn (define-condition demo nil ()) (typep (make-condition (quote demo)) (quote condition)))'
```