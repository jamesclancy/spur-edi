**Acknowledgements.** Spur writes EDIFACT and X12 acknowledgements itself from the parse result
(accepted, accepted with errors or rejected), as each partner's settings ask. Each one needs its
grammar in the tenant, from your own X12 definitions or UNECE download; without it, nothing is sent
and the file gets a warning. Acknowledgements that partners send back are matched to the files they
answer, and one that does not arrive in time becomes overdue. Read
[acknowledgements](acknowledgements.md).
