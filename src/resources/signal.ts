import { dependencyKey, type QueryDependencies } from '../core/query-dependencies';
/** Observable host-owned state for progress/lifecycle facts that do not belong in business storage. */
export function observableRecord<T extends object>(dependencies: QueryDependencies, name: string, initial: T): T {
  return new Proxy(initial, {
    ownKeys(target) { dependencies.read(dependencyKey('source', name)); return Reflect.ownKeys(target); },
    has(target, key) { dependencies.read(dependencyKey('source', name)); return Reflect.has(target, key); },
    get(target, key, receiver) { dependencies.read(dependencyKey('source', name)); return Reflect.get(target, key, receiver); },
    set(target, key, value, receiver) {
      dependencies.assertWritable();
      const previous = Reflect.get(target, key, receiver);
      const result = Reflect.set(target, key, value, receiver);
      if (result && !Object.is(previous, value)) dependencies.source(name);
      return result;
    },
    deleteProperty(target, key) {
      dependencies.assertWritable();
      const exists = Reflect.has(target, key), result = Reflect.deleteProperty(target, key);
      if (exists && result) dependencies.source(name);
      return result;
    },
  });
}
