# Fixed seeds

The addresses a PCoin node falls back to when it knows no peer yet and neither DNS
seed (`dnsseed.pc.am`, `seed.pc.am`) answers. They are compiled into
[src/chainparamsseeds.h](/src/chainparamsseeds.h).

**Never fill these files from a Bitcoin seed list.** This folder comes from Bitcoin
Core, whose README fetched the seeds of the Bitcoin network. `nodes_main.txt` once
held 2,031 Bitcoin nodes; one regeneration would have built them into every PCoin
node. `makeseeds.py` belongs to that procedure and is not used here.

To change the list:

1. Edit `nodes_main.txt` by hand. The comments at its top say what may stand there:
   PCoin nodes on a stable, hosted address that accept connections on port 9444. A
   seed that was released once can only be withdrawn by the next release.
2. Check each one from outside its own network: `nc -vz <address> 9444`.
3. Generate the header and keep only `chainparams_seed_main`, because no other
   network has fixed seeds (`src/kernel/chainparams.cpp` clears them):

   ```
   python3 contrib/seeds/generate-seeds.py contrib/seeds > /tmp/seeds.h
   ```

The live names are watched by `pcoin-bootstrap-watch`, see
[SEED-MONITORING.md](/doc/SEED-MONITORING.md).
