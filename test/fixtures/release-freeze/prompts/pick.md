# Ticket runner: pick

Move one ticket forward while I am away. This run only picks; it changes nothing. Read `RULES.md` and `scope.md` first.

A candidate:

- has a title starting `BUILD ·` or `IMPLEMENT ·`; DECISION, DOCS, and VERIFY work needs people;
- is in Todo or In Progress with every blocker Done; In Review waits on people;
- builds or changes nothing marked under "Waiting" or "Cut" in `scope.md`;
- has no comment or description line saying it waits on a person or decision.

Prefer started over unstarted, then higher priority, then earlier due date. With no candidate, pick nothing and explain why each ticket was skipped.
