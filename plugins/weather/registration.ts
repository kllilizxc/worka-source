import type { WorkaExtensionHost, ResourceDefinition } from '../../src/host';
import { registerWeatherResources } from './provider';
import { registerDomainProvider } from '../adapter-registration';

export function registerWeather(host: WorkaExtensionHost) {
  const resources: Record<string, ResourceDefinition> = {};
  registerWeatherResources({register: (name, definition) => {resources[name.slice('extension.weather.'.length)] = definition; return () => {}; }});
  return registerDomainProvider(host, 'weather', () => {}, resources);
}
