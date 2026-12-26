# Circuit Drift Labs identity and navigation

The owner requested shared CDL branding and a home link on every project page on 2026-12-02.

The canonical destination is https://djshellshoxxx.github.io/circuitdriftlabs/.
The official local mark in `docs/assets/cdl-mark.svg` is copied from
`djshellshoxxx/circuitdriftlabs/assets/mark.svg` (blob
`8b2dc2e2ae48bd667cf089bf8bd3155d8588dcdf`).

Both the application shell and the scriptless recovery portal include the same
authored footer anchor, defined exactly in
`apps/web/scripts/cdl-brand-policy.mjs`. The mark is inline, so it adds no image
request or remote dependency. Navigation occurs only when the user activates the
link. The anchor sends no referrer; it contains no parameters or private data.

## Content boundary

This one canonical link is the only exception to the external-link policy for the portal
and static HTML. The pages-demo React bundle also renders a plain "View source" anchor to the
project repository (`https://github.com/djshellshoxxx/p2p-offramp`). That is a project link,
not a CDL brand link. The HTML artifact policy does not inspect it, so no check enforces its
target; it is disclosed in `PUBLIC_DEMO.md`. The external-link, script, event-attribute and
resource restrictions stay in place for every authored HTML document. The portal CSP,
including `img-src 'none'`, `connect-src 'none'` and `script-src 'none'`, is unchanged.
The policy helper recognizes only one byte-exact element in the authored document
footer directly under `html/body` (or a standalone footer test fixture), optionally
inside one paragraph. It requires balanced authored tags.
It does not recognize the same text inside quoted attributes, comments, raw-text
elements, inert/select/frameset contexts or SVG/MathML/foreignObject contexts. Malformed tag or attribute syntax
stops exception recognition and leaves the remaining bytes for the original checks.
All raw prohibited-content checks
run before the exception; the portal's general SVG prohibition still applies to
every other SVG. This is a closed authored-template rule, not a general sanitizer.

The helper is included in the portal's source identity inputs. Changes to the
mark or anchor require updating the exact constant and both authored templates,
then passing the existing artifact-policy and portal tests, including mutation
and context cases. Never replace this exception with a domain-wide URL allowlist.

## Theme and verification

The portal uses CDL dark neutral colors and the teal link accent. The application
retains its existing light layout and design-token accent (`apps/web/src/ui/design/tokens.css`);
only the shared footer uses the dark CDL mark and palette. Existing warnings, recovery disclosures,
disabled trading gates and offline behavior remain applicable.

This change was prepared with static source and policy inspection. Runtime builds,
browser tests and the Node test suites require the repository's normal toolchain;
they must not be described as passed without recorded execution results.
