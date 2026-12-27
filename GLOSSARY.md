# Agent Skills

The language of the development flow that the skills in this repository carry into every consumer
repository.

## Language

### Unattended delivery

**Delivery run**:
One unattended pass over a fixed list of ready tickets in one repository, taking each from
implementation to a landed pull request.
_Avoid_: Run (a CI run), autopilot, autonomous mode

**Grant**:
The authority a person gives one **delivery run** by starting it. It covers only the tickets listed
when the run starts, and ends with the run.
_Avoid_: Approval (which names one pull request), waiver, permission

**Hold**:
To leave a ticket's finished pull request open for a person to land, because it changes a path the
repository reserves for them or one of the **delivery run**'s own limits, or because the merging
guide leaves it to them. A hold is not a failure. The tickets that depend on it are **set aside**.
_Avoid_: Block, park

**Park**:
To give up on a ticket the **delivery run** cannot finish, and continue with the rest. The tickets
that depend on it are **set aside**.
_Avoid_: Skip, block, hold

**Set aside**:
To leave a ticket because one it depends on was parked or held. Usually it was not started yet. It
does not count as a **park**.
_Avoid_: Park, skip, block

**Halt**:
To end a **delivery run** before its list is done, because continuing could make things worse.
_Avoid_: Stop, abort, park
