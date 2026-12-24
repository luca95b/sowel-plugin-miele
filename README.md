# sowel-plugin-miele

Sowel integration for connected **Miele washing machines**, through Miele's official cloud API.
Read-only: it shows what the machine does and does not control it.

## Setup

1. Pair the machine with the Miele app, as usual.
2. Ask for API credentials on the [Miele developer portal](https://developer.miele.com/get-involved).
   They can take about an hour to become active. If Home Assistant already uses a pair, ask for
   another one: Miele limits the number of tokens per pair.
3. In Sowel, fill in the settings, then press **Connect** and sign in with your Miele account.

| Field             | Value                                                                               |
| ----------------- | ----------------------------------------------------------------------------------- |
| **Client ID**     | from the Miele portal                                                               |
| **Client secret** | from the Miele portal                                                               |
| **Redirect URI**  | the address you open Sowel with, followed by `/api/v1/plugins/miele/oauth/callback` |

Your browser follows the redirect, not Miele's servers, so Sowel does not have to be reachable from
the internet.

## What Sowel gets

Needs Sowel 1.102.1 or later.

One device per washing machine: state, phase, progress, remaining time, door, energy and water of
the cycle, program, spin speed, and the two TwinDos detergent levels when the machine has them.
Create a **Washing machine** equipment on it. Program, spin speed and detergent levels are listed
under **Other data**, also when the machine is off.

Changes arrive live. Detergent levels are read every 30 minutes and at the end of each cycle.

Other Miele appliances on the account are ignored.

### From 0.1.0

The door is now `door` (open or closed) instead of `door_open`, `failure` is part of the state, and
`remaining_time_str` is gone. An existing Appliance equipment keeps working: add the door from the
missing data its page offers. Sowel does not let you change its type; to have a **Washing machine**
instead, create a new equipment on the same device, then delete the old one.
