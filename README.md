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

One device per washing machine: state, phase, program, progress, remaining time, spin speed, door,
failure, energy and water of the cycle, and the two TwinDos detergent levels when the machine has
them. Create an **Appliance** equipment on it.

Changes arrive live. Detergent levels are read every 30 minutes and at the end of each cycle.

Other Miele appliances on the account are ignored.
