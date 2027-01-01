A few of the flows Spur runs. The partners and files in them are invented.

**Orders, invoices and despatch advices in EDIFACT.** A retailer and its suppliers exchange them as
UN/EDIFACT interchanges, checked against grammars the retailer generates from its own UNECE
download. Spur sends acknowledgements for the files it receives, as each partner's settings ask,
matches the ones that come back to the files it sent, and marks a late one overdue. Read
[UN/EDIFACT directories](grammars/edifact.md) and [acknowledgements](acknowledgements.md).

**From CSV or JSON to the customer's EDI, and back.** A supplier's ERP writes orders as CSV or JSON,
a mapping turns each one into the customer's EDI, and Spur adds the envelope and control numbers
from the customer's envelope profile. EDI that comes back is mapped to the JSON the ERP reads. The
[starter kit](starter-kit.md) does both, from JSON to X12 and from X12 to JSON, for its invented
partners `KIT-NORTH` and `KIT-SOUTH`.

**A file dropped over SFTP, or pushed over AS2 or HTTP.** A partner drops a file in an SFTP folder,
or pushes it to an AS2 or HTTPS endpoint. An inbound channel receives it, a route parses and
translates it, and an outbound channel delivers the result, for example to an S3 bucket or to
another partner's SFTP server. The [channels guide](channels/index.md) covers each type.

**X12 with definitions you supply.** Spur ships the X12 envelope only, so a buyer that trades in X12
describes each transaction set it is licensed to use in a JSON template and imports it, in the
console or on the command line. Spur then writes the envelopes and numbers them, and, once the
acknowledgement is described too, sends X12 acknowledgements. Read
[X12 definitions](grammars/x12.md).

**The next partner, set up like the last one.** The guided flow **New partner from a model** copies
a partner's envelope profiles, channels, routes and translation rules, and asks only for the fields
that must differ. Each partner's go-live checklist then shows what is done and what is missing.
Read [partner onboarding](onboarding.md#new-partner-from-a-model-partner).
