---
name: worka-weather
description: View weather, set location and units, search places, or refresh weather data.
---

Location and units are local configuration; weather results are loaded for that configuration. Use `usePlace` for a confirmed place and `setUnits` to change units. If no city is configured, setup may call `locateByNetwork` as a default. Tell the user the result is an estimate that they can change; never replace an existing selection automatically or treat the estimate as user-confirmed.

Check the result's place and units when reading it; do not present old data for a different place as current. Valid configuration changes register a refresh in the same transaction. view is a read-only snapshot query; searchPlaces and refreshForecast are explicit actions that read external services. A missing snapshot returns pending, not success. Call refreshForecast for a fresh forecast; ordinary view revalidation makes no network request. The external input to setUnits is `{units:"metric"}` or `{units:"imperial"}`.
