# Device sign-in acceptance coverage

This page lists the acceptance coverage for the [device sign-in protocol](../device-sign-in.md).
It was written with the design for [#504](https://github.com/sympoies/salon/issues/504).

## Pairing and enrollment

The HTTP acceptance suite covers:

- code expiry, approval, wrong principal/verifier and immutable claim;
- cancellation and concurrent single use;
- source/main-generation changes;
- rates and failure-oracle behavior.

Also test:

- both recipient confirmations;
- unsolicited remotely approved links;
- cancel/reset;
- no pre-consent cookie/native installation.

Credential kinds:

- Device bearer, cookie and login must fail enrollment, pairing cancellation and Renew.
- So must device-bearer-plus-main-cookie.
- Main authentication must succeed under the existing origin gate.

## Expiry, renewal and revocation

- Test exact 30-day authorization expiry with a retained browser cookie.
- Test unchanged expiry under reads, cookie refresh and activity.
- Test explicit main-authorized Renew to now + 30 days.
- Test selected-browser authentication beyond its original authorization deadline.
- Refuse wrong-principal, revoked and expired renewal.
- Exercise transactional renew/audit and revoke ordering.
- Metadata and audit must omit secrets and hashes.
- Test bearer, cookie, ticket and stream revocation.
- Test original token behavior and unchanged no-auth/tester restrictions.

## Secret exclusion

- Check synthetic secret sentinels against SQLite rows, logs/debug events and malformed-body errors.
- Also check listing, unrelated responses and retained URLs.
- Allow only intended delivery surfaces.
- Client acceptance also covers synthetic sender, recipient and device-list UI at widths 390 and 1280.
- The project gate checks the edge contract.
- Real native transport acceptance remains a separate check.

## Evidence

- Source inspected at `1934334e0aa1a5a8aaf5aa0a679bd26fd1029b59`.
- Inspected areas: edge auth/server/config/csrf/accessStore, testCredentials/http, UI
  runtime/api/Login/Settings/debugLog and existing authentication tests.
- The owner requirements are recorded in [#504](https://github.com/sympoies/salon/issues/504).
- The design follows the device-confirmation/phishing considerations in
  [RFC 8628](https://www.rfc-editor.org/rfc/rfc8628.html#section-5).
- It follows secret exclusion in
  [OWASP logging guidance](https://cheatsheetseries.owasp.org/cheatsheets/Logging_Cheat_Sheet.html#data-to-exclude).
- It is a Salon pairing protocol, not an OAuth interoperability implementation.
- The implementation and its validation results are recorded with the corresponding change.
