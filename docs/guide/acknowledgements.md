# Acknowledgements

EDI partners confirm each other's files with acknowledgements: small EDI documents that say whether
an interchange, a group or a message was accepted, accepted with errors, or rejected. Spur handles
both directions:

- **Acknowledgements Spur sends** for the files a partner sends us. The engine writes them; your
  mappings do not.
- **Acknowledgements the partner sends us** for the files we send. Spur matches them to the file
  they answer, records the result, and tells you when one is late or rejects the file.

AS2 MDNs are a third, separate thing: transport receipts, covered at the end of this page.

This page names the acknowledgements Spur generates but does not show their layouts.

## Acknowledgements Spur sends

Spur generates these acknowledgements from the result of parsing and validating the inbound file
(REQ-ACK-001):

| Acknowledgement | Answers | Setting |
| --- | --- | --- |
| X12 997 | each functional group received | [`acknowledgement.kind`](reference/partner-attributes.md#attributes-acknowledgement-x12-997) `x12-997` |
| X12 999 | each functional group received | [`acknowledgement.kind`](reference/partner-attributes.md#attributes-acknowledgement-x12-999) `x12-999` |
| X12 TA1 | each interchange received, in addition to the 997 or 999 | [`acknowledgement.ta1`](reference/partner-attributes.md#attributes-acknowledgement-x12-997-ta1) |
| EDIFACT CONTRL | each interchange received | [`acknowledgement.kind`](reference/partner-attributes.md#attributes-acknowledgement-edifact-contrl) `edifact-contrl` |

Each one says accepted, accepted with errors, or rejected, and gives the location of each error
the parser found. A CONTRL reports either on the interchange as a whole or on each message in it, as the
partner's [`acknowledgement.level`](reference/partner-attributes.md#attributes-acknowledgement-edifact-contrl-level)
says.

Spur never acknowledges an acknowledgement: an inbound 997, 999 or CONTRL gets no answer, or two
systems would answer each other for ever. TRADACOMS and IDoc have no acknowledgements; a partner
of those editypes that asks for one gets none, without an error.

### What Spur needs to send them

Spur ships no X12 transaction set definitions (see [Grammars](grammars/x12.md)) and no EDIFACT
directory content. To send a 997 or 999, the tenant needs a grammar for it, for the version of the
group being answered; a TA1 also needs one of them. To send a CONTRL, the tenant needs the CONTRL
grammar from a directory pack it generated (see [EDIFACT grammars](grammars/edifact.md)). When the
grammar is missing, nothing is sent and the inbound file gets an `ACK_NOT_SENT` warning that says
why. The inbound file itself is processed as usual.

### Partner settings

What we send a partner is set in the partner's
[`acknowledgement`](reference/partner-attributes.md#attributes-acknowledgement) attribute, under
**Config > Partners** (REQ-ACK-002):

- Which acknowledgement: [`acknowledgement.kind`](reference/partner-attributes.md#attributes-acknowledgement-x12-997),
  as in the table above. Unset, the partner gets none.
- When: [`acknowledgement.when`](reference/partner-attributes.md#attributes-acknowledgement-x12-997-when)
  is `always`, `on-error` (only for a file with errors) or `never`.
- On which leg: [`acknowledgement.outboundLegId`](reference/partner-attributes.md#attributes-acknowledgement-x12-997-outboundLegId)
  names the outbound route leg that delivers it, which may be on another route. Unset, it goes on
  the reply leg: the first leg of the inbound file's route whose filters match the acknowledgement.

The acknowledgement is an outbound file like any other: the leg's channel delivers it, its envelope
comes from the partner's envelope profiles (see [Envelopes](envelopes.md)), its control numbers
come from the same counters as every other file to the partner, and an envelope override hook on
the profile applies to it.

## Acknowledgements the partner sends us

Two separate settings are involved, and they do different things:

- The envelope asks the partner to acknowledge: ISA14 from
  [`acknowledgementRequested`](reference/envelopes.md#x12-acknowledgementRequested) asks for a
  TA1, and UNB 0031 from
  [`acknowledgementRequest`](reference/envelopes.md#edifact-acknowledgementRequest) asks for a
  CONTRL. Many partners send acknowledgements without being asked.
- [`acknowledgesOurFiles`](reference/partner-attributes.md#attributes-acknowledgesOurFiles) tells
  Spur that the partner acknowledges the files we send, so Spur waits for each acknowledgement and
  notices when one is late. It is off by default.

### When an acknowledgement is expected

When Spur has sent a file, it sets the file's `ack_due_at` and its acknowledgement state to
`expected` (REQ-ACK-004). `ack_due_at` is the time the file was sent plus the first of these that
is set:

1. the partner's **Ack SLA** in minutes, on the partner form;
2. the tenant's default acknowledgement SLA;
3. 24 hours.

`ack_due_at` is set only for X12 and EDIFACT files to a partner with
[`acknowledgesOurFiles`](reference/partner-attributes.md#attributes-acknowledgesOurFiles) on, and
never for a file that is itself an acknowledgement (a 997, 999, TA1 or CONTRL). It is not set for
TRADACOMS, IDoc and every other format, nor for any file to a partner with the setting off; such a
file has no acknowledgement state and can never become overdue. What we send the partner
(the [`acknowledgement`](reference/partner-attributes.md#attributes-acknowledgement) attribute)
plays no part.

### Matching an acknowledgement to our file

An inbound 997, 999 or CONTRL is matched before any translation (REQ-ACK-003). The partner that
sent it must be the partner the file went to, so another partner's acknowledgement with the same
numbers never matches.

- A 997 or 999 finds the file by the group control number (GS06) of the group it answers. Spur
  records the GS06 of every X12 file it sends for this. The transaction set numbers (ST02) in it
  say which sets were accepted or rejected.
- A CONTRL finds the file by its UNB interchange reference. The UNH references in it say which
  messages were accepted or rejected.

The file's acknowledgement state becomes one of:

| State | Meaning |
| --- | --- |
| `accepted` | The partner accepted everything. Accepted with errors counts as accepted; the notes go on the file as an `ACK_NOTES` event. |
| `partial` | The partner accepted some documents and rejected others. |
| `rejected` | The partner rejected the file or every document in it. |

A rejected file gets the error `ACK_REJECTED`, but its status stays `ok` at stage `sent`: the file
was delivered, and retry or discard would change nothing. It is listed under **Rejected by
partner** on the **Errors** screen, where its action is resend. It leaves that list when a later
acknowledgement gives it another result.

Other things that can happen:

- A later acknowledgement for the same file replaces the result, with an `ACK_REPLACED` event that
  names both. This also applies to a file that is already `overdue`: a late acknowledgement still
  records its result.
- When several files we sent have the reference, for example after a counter reset or a
  wrap-around, the newest one sent before the acknowledgement arrived is matched, with an
  `ACK_AMBIGUOUS` warning that lists the others.
- An acknowledgement that matches no file we sent is kept, with an `ACK_UNMATCHED` warning on it.
- An acknowledgement that arrives from a partner with
  [`acknowledgesOurFiles`](reference/partner-attributes.md#attributes-acknowledgesOurFiles) off is
  matched and recorded all the same.

After matching, an inbound acknowledgement that no translation rule matches skips translation: it
ends `ok` without translation and without a `NO_TRANSLATION` error, with an `ACK_NOT_TRANSLATED`
event (Q-285). If you want acknowledgements forwarded, for example to your ERP, add a translation
rule for them like for any other document.

### Overdue acknowledgements

Every 15 minutes, housekeeping looks for files whose acknowledgement state is still `expected` and
whose `ack_due_at` has passed. Each becomes `overdue`, with an `ACK_OVERDUE` warning on the file.
You see them:

- on the dashboard, in the **Overdue acknowledgements** total;
- on the **Outbound** screen, with the **Ack state** filter set to overdue, where the **Ack due**
  column shows when each was due;
- as alerts, if an admin adds an alert rule for overdue acknowledgements under
  **Admin > Alert rules**, with an email or webhook to notify.

## AS2 MDNs

When a file goes out over AS2, the partner's AS2 server returns an MDN (REQ-ACK-005). An MDN is a
transport receipt: it says the file arrived intact and the partner's server could read it, not
that the partner accepted the documents in it. Spur records it on the outbound file as an event,
separately from the acknowledgement state, so an MDN never sets a file to `accepted`. The AS2
outbound channel's [`mdnExpected`](reference/channels/as2.md#as2-out-mdnExpected) setting says
whether the partner returns one.

Keep [`acknowledgesOurFiles`](reference/partner-attributes.md#attributes-acknowledgesOurFiles) on
for an AS2 partner that also sends 997, 999 or CONTRL acknowledgements.

## Runbook: an overdue acknowledgement

1. **Find the file.** Open it from the alert, the dashboard total or the **Outbound** screen
   filtered to overdue. Note the partner, the file name and its control reference.
2. **Check that it was delivered.** The file's events show the delivery receipt, and for AS2 the
   MDN. If the delivery failed or the MDN is negative, it is a transport problem: fix the channel
   and resend the file.
3. **Look for an acknowledgement that did not match.** Open the inbound files from the partner
   since the file was sent, and look for an `ACK_UNMATCHED` warning. Its details give the reference
   the acknowledgement named. Common causes:
   - the partner answered with numbers we did not send, for example after one side reset a counter;
   - the acknowledgement's sender identifiers resolved to another partner, so check the partner's
     identifiers;
   - the acknowledgement was not recognised as one, for example because it failed to parse; look
     for an inbound file in error from the partner.
4. **Ask the partner.** If nothing arrived, ask whether they received and acknowledged the file.
   Some partners send acknowledgements only when asked in the envelope: turn on
   [`acknowledgementRequested`](reference/envelopes.md#x12-acknowledgementRequested) or
   [`acknowledgementRequest`](reference/envelopes.md#edifact-acknowledgementRequest) in their
   profile.
5. **Resend if they did not get it.** Use resend on the file, and tell the partner it is coming.
6. **Adjust the settings when the pattern repeats.** A partner that always answers late needs a
   longer **Ack SLA**; a partner that never acknowledges should have
   [`acknowledgesOurFiles`](reference/partner-attributes.md#attributes-acknowledgesOurFiles) off.

For a rejected file, read the `ACK_REJECTED` error and the acknowledgement it names (its details
give the acknowledgement's id), fix the cause with the partner, and resend from **Rejected by
partner** on the **Errors** screen.
