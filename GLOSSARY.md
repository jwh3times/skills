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

### Panel

**Panel**:
A group of independent **participants** working from one **brief** to improve an idea, spec or plan.

**Brief**:
The shared starting point for a **panel**. It contains the original material, the goals and
boundaries already agreed, and the questions that remain open.

**Binding constraint**:
A requirement or settled decision that every proposal must respect. A **participant** can
challenge it with evidence, but only the user can change it.

**Participant**:
One independent session on a **panel**. Two sessions using the same model at different effort
levels are two participants.

**Cross-review**:
An assessment by each **participant** of the other proposals against the **brief**, with the
authors' identities withheld.

**Rebuttal**:
A **participant**'s response to anonymous critiques of its own proposal, including any revisions.

**Synthesis**:
One coherent revision of the original idea, spec or plan that combines the strongest compatible
parts of the proposals within the **brief**.

**Final review**:
An independent check of the **synthesis** against the **brief** and the proposals for omissions,
conflicts and new problems.
