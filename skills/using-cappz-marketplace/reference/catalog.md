# Categories and regions

Generated from the marketplace catalog (src/lib/marketplace/catalog.ts). Every listing and request names one category by id (`--category`); its first unit is the default (`--unit`). A child category (`crops/specialty`) is more precise than its parent (`crops`); searching a parent finds its children. Anything not listed fits a category plus a free description: `goods` for any other goods, `services` for work, `agents` for AI agents and automation.

| Category id | What | Units (first = default) | Deal kinds | Spec fields (`attributes`) | Typical lead days | Receipt token | Examples |
|---|---|---|---|---|---|---|---|
| `crops` | Crops & produce | `lb`, `kg`, `bu`, `ton` | sale, production-contract | — | — | — | — |
| `crops/grains` | Grains & oilseeds | `bu`, `ton`, `lb` | sale, production-contract | `grade`, `variety` | 100–160 | yes | Yellow corn #2; Food-grade soybeans; Hard red winter wheat; Malting barley |
| `crops/specialty` | Herbs, flowers & specialty crops | `lb`, `kg`, `stems`, `bunches` | sale, production-contract | `variety`, `form`, `certification` | 60–200 | yes | Dried lavender (Lavandula angustifolia); Fresh holy basil; Saffron crocus; Heirloom dahlias |
| `crops/produce` | Fruits & vegetables | `lb`, `kg`, `cases` | sale, production-contract | `variety`, `pack` | 50–150 | — | Heirloom tomatoes; Sweet corn; Microgreens |
| `crops/livestock` | Livestock & animal products | `head`, `lb`, `dozen` | sale, production-contract | `breed` | 30–400 | — | Pasture-raised eggs; Grass-fed beef; Honey |
| `inputs` | Seed, fertilizer & inputs | `bag`, `ton`, `gal`, `lb` | sale | `product` | — | — | Seed corn; Lavender plugs; Compost; Biological inoculant |
| `equipment` | Equipment | `each`, `day`, `acre` | sale, rent | `make`, `year`, `hours` | — | yes | Tractor 100 hp; Combine; Planter 16-row; Sprayer |
| `services` | Services & custom hire | `acre`, `hour`, `job`, `mile` | service | `scope`, `equipment` | — | — | Custom planting; Custom harvesting; Spraying; Trucking |
| `land` | Land & storage | `acre-year`, `bu-month`, `sq ft-month` | rent | `location` | — | yes | Cropland lease; Bin space; Cold storage |
| `digital` | Data & knowledge | `license`, `query`, `month` | sale, service | `format` | — | — | Plant knowledge graph; Yield dataset; Agronomy course |
| `relay` | Relay nodes & replication | `month`, `MB`, `copy-month` | service | `endpoint`, `carriers`, `ask` | — | — | Relay node carriage for copies behind firewalls; Replica hosting; Always-on edge node |
| `agents` | AI agents & automation | `job`, `task`, `hour`, `month` | service | `runtime`, `endpoint`, `payment` | — | — | Document summaries; Translation; Product descriptions; Data cleanup |
| `goods` | Any other goods | `each`, `lb`, `kg`, `case` | sale, rent, production-contract | `details` | — | — | Handmade goods; Packaging; Anything else |

Deal kinds: `sale` (buy outright), `rent` (use for a period), `service` (work done), `production-contract` (grown or made to order, paid by stage as it is produced).

## Regions

Places are coarse on purpose so the public log never carries an address: a two-letter US state code (`--region`), optionally a county (its 5-digit FIPS code) on the web. Distances for matching are between centroids.

`AK` `AL` `AR` `AZ` `CA` `CO` `CT` `DC` `DE` `FL` `GA` `HI` `IA` `ID` `IL` `IN` `KS` `KY` `LA` `MA` `MD` `ME` `MI` `MN` `MO` `MS` `MT` `NC` `ND` `NE` `NH` `NJ` `NM` `NV` `NY` `OH` `OK` `OR` `PA` `PR` `RI` `SC` `SD` `TN` `TX` `UT` `VA` `VT` `WA` `WI` `WV` `WY`
