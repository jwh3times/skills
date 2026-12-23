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
To leave a ticket's finished pull request open for a person to land, because it touches a path the
repository reserves for them. A hold is not a failure.
_Avoid_: Block, park

**Park**:
To set aside a ticket the **delivery run** cannot finish, along with the tickets that depend on it,
and continue with the rest.
_Avoid_: Skip, block, hold

**Halt**:
To end a **delivery run** before its list is done, because continuing could make things worse.
_Avoid_: Stop, abort, park
