# Weather note

Shows current weather on the Worka desktop, with conditions, temperature and precipitation probability over the next 24 hours, a seven-day forecast, and controls for city and units.

## Data sources

- Weather and forecasts: [Open-Meteo](https://open-meteo.com/); no registration or API key is needed, and noncommercial use is free.
- City search: Open-Meteo Geocoding API, also without a key.
- Network location: ipwho.is, without a key. Setup may use it as a default when no city is configured. The exit IP may not match the user's location; the estimate can be changed and never replaces a selected city automatically.

The UI uses shared shadcn/Radix components, already included in the note runtime. Weather icons are custom SVGs and require no icon library.

## Structure

- `actions.ts`: view and searchPlaces are queries; setUnits and usePlace change configuration, and locateByNetwork locates on user request or as the unset setup default. The host weather adapter shares reads, freshness and failure recovery. The note neither creates a refresh schedule nor persists a forecast copy.
- `view.tsx`: compact shows location, temperature, weather graphics and the next six hours. Expanded shows current metrics, 24-hour curves and a seven-day forecast.

## Configuration and queries

`model.ts` is the source of truth for the configuration schema, defaults and update checks; `ctx.config` stores place and units. The note has no persistent weather state. Status, errors, current conditions, hourly and daily data are view query results; check their place and units when reading them. `forecast.ts` provides pure projections and place matching. React subscribes to the forecast through the typed `useQuery` from `useNote`, while form drafts remain local to React.

Changes to `view.tsx` or `actions.ts` require explicit code activation.

The forecast query only observes the provider's published snapshot and returns pending until ready. Installation and valid configuration changes register refreshForecast. The same action fills a missing cache on first visibility and handles manual refresh; the query does not make network requests. City search is the explicit searchPlaces action. A failed refresh retains published data. No additional polling or persistent note worker is created.
