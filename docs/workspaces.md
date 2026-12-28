# Workspaces and groups

A **workspace** is a named, saved layout of panes: which sessions, previews
and panels are open and how they are arranged. Switching workspace swaps the
whole layout. A **group** is a coloured folder of workspaces; a workspace is
in at most one group, or in none ("No group").

Order is yours: workspaces keep the order you give them within their group,
and groups are listed by name.

## Two open dashboards

Two browsers or devices can have Mullion open on the same workspace. They share
one arrangement, divider positions included, saved as proportions, so it fits
each screen. A desktop or tablet saves it shortly after a real change: a pane
added, closed or moved, a tab moved, or a divider dragged. A title changing,
picking a tab or resizing the window saves nothing. Switching to a workspace
loads the layout the server has at that moment; if the server does not answer
quickly, the copy the page already holds is shown instead.

An open dashboard is not updated live. When you come back to a window (it
becomes visible or gets focus) and it has no change of its own, it quietly
takes a newer layout. If both windows changed the arrangement, the later save
is refused, and that window says the workspace was changed in another one.
Nothing more is sent until you choose:

- **Load that version** replaces your arrangement with the saved one. If that
  one cannot be fetched, the notice stays and your arrangement is left alone.
- **Keep mine** saves your arrangement, as it is now, over it.

The two layouts are not merged. Phones and the two-halves view never save a
layout.

## Where you manage them

- **The rail's workspace chip.** The chip at the top of the left rail shows
  the current workspace's initial in its group's colour, its name, and one
  colour square per group (grey for "No group"). It opens the workspace
  picker: a popover beside the chip under a mouse, a bottom sheet under touch.
- **The docked sidebar's Workspaces section** (desktop) lists the same tree,
  with collapsible groups.

## Pinning a project to a workspace

On desktop, the left sidebar's project tree and the right sidebar's project
picker list only the projects in the current workspace: the ones with a
session open in its layout, plus any project pinned to the Dock. Every other
project sits in the tree's collapsible "Other projects" section. Once you
close a project's last session in a workspace, it drops out of the tree and
the picker.

The tree (not the picker) makes one exception: a project where a coordinator
open in this workspace has live child sessions stays in the tree, listing just
those children, until they end or the coordinator's pane closes
(see "Across projects" under [Dispatching a child session to another host](multi-host.md#dispatching-a-child-session-to-another-host)).

**Pin the project to the workspace** to keep it in the tree, the picker, and
the Dock, even with nothing of it open:

- In the tree, open the project's "⋯" menu and choose **Pin to this
  workspace**. This works on a project under "Other projects" too.
- In the ⌘K palette, open **Project:** _name_ and choose **Pin to this
  workspace**. The palette can switch to any project.

A pinned project shows a small pin next to its name. Choose **Unpin from this
workspace** from the same menus to remove the pin. Pinned projects come after
the projects with open sessions, in the order you pinned them. A workspace
with nothing open but with pins lists the pinned projects instead of an empty
tree, and the Dock shows their sections instead of its empty-workspace line.

A workspace pin is not a Dock pin:

|                    | Workspace pin                                                         | Dock pin ("+ Add project")                          |
| ------------------ | --------------------------------------------------------------------- | --------------------------------------------------- |
| Where it applies   | This workspace only                                                   | Every workspace                                     |
| Where it is stored | On the server: every browser and device                               | In this browser only                                |
| What it adds       | The sidebar tree, the right-sidebar picker, and a Dock section (no ×) | A Dock section (with a ×), plus the tree and picker |

Deleting the workspace or the project removes its pins. The phone shows every
project and has no pin option, but it uses the pins: its New session launcher
preselects a workspace the chosen project is pinned to, and the active
workspace for a project pinned nowhere.
A project pinned to the active workspace stays there. One pinned to several
others goes to one of them, which need not be the first the row lists. Picking a
workspace in the launcher's Workspace row overrides that for the launch.

## The workspace picker

Each group is a section: a header with the group's colour, its name, the
number of workspaces in it and a "⋯" menu (Rename, Delete group), then its
workspaces indented under it. Workspaces in no group follow in their own
"No group" section once any group exists. A search box at the top filters by
workspace or group name. A tap or click on a row switches to that workspace;
its "⋯" menu has Rename, Move to _group_, Move to No group and Delete
workspace. "New workspace" and "New group" sit at the bottom.

### Reordering

Every row has a drag handle (⠿) on its left.

- **Drag the handle** with a mouse or a finger to move the row. A line shows
  where it will land. Drop it between two rows of the same group to reorder,
  in another group (an empty group shows a "drag one here" box) to move it
  there, or in "No group" to take it out of all groups; "No group" appears as
  a target while you drag even when nothing is in it yet. Near the top or
  bottom edge the list scrolls. **Escape**, or letting go away from the
  list, puts the row back.
- Only the handle drags: under touch, swiping on a row still scrolls the
  list.
- **From the keyboard**, focus a row's handle and press **Arrow Up** or
  **Arrow Down** to move it within its group; a screen reader announces the
  new position. Use the row's "⋯" → **Move to** _group_ or **Move to No
  group** to move it between groups.
- Reordering is off while a search filters the list, since the rows shown
  are then not the group's full order: clear the search first.

The docked desktop sidebar's Workspaces section drags the same way: drag a
row's handle between rows, into a group, onto a group's header (it lands
first in that group, a collapsed group included) or into the ungrouped list
("Drop here to ungroup" when it is empty). Escape, or letting go away from
the section, puts the row back. Its handle has no keyboard reordering: use
the picker for that.

The order is saved on the server, so every device sees it.
