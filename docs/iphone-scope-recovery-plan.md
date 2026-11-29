# Old device recovery: receipt inspection (development only)

The production device marker, journal binding, WAL and replica state are not modified by this module. It does not run from the app or use a live account. The isolated test invokes the current registration's mock read transport only, compares complete atomic units against a fixed project head, and retains exact, absent and conflicting units distinctly. A second head check and a stable local queue check reject changes during inspection.

The existing SQL contract makes event IDs unique per owner and checks the complete envelope, including device ID. Group IDs are similarly scoped per owner and a member cannot be retroactively moved into a different group. Consequently neither an absent event in one project nor an exact receipt authorizes reusing an old device or rebinding a journal. Do not replay or ACK anything on the basis of this inspection.

Remaining implementation gates: read and hash the original legacy WAL/claims and all referenced bytes, inspect a durable replica read from disk, verify the actual old/current baseline and current auth generation, preserve immutable revision identities and group boundaries, design a crash-recoverable migration transaction across the stores and an ownership-safe server protocol, verify on two physical iPhones, then obtain production release clearance. Never change the production DB, Storage, or device markers during this experiment.

Run: node tests/iphone_scope_recovery_plan.test.cjs
