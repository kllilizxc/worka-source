import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from '@realiz3r/worka-ui';
import { ui } from './ui-copy';
import { preferenceModel, resolveModelPreferenceValue, secondReasoningEffort,
  type ModelPreference, type ModelRole, type PreferenceCatalog } from '../model-preference';

export type ModelSettingsScope = 'global' | ModelRole;
export type ModelSettingsValues = Record<ModelSettingsScope, ModelPreference>;
export const MODEL_SETTINGS_SCOPES = ['global', 'recommendation', 'connection', 'note', 'decisions'] as const;
export function globalModelPreference(catalog: PreferenceCatalog): ModelPreference {
  const { provider, model, reasoningEffort } = catalog.default;
  return { model: { provider, model }, effort: reasoningEffort === undefined ? 'inherit' : { id: reasoningEffort } };
}

/** Global defaults stay visible above the collapsible object-specific settings. */
export function ModelSettingsForm({ catalog, values, disabled, container, onChange }: {
  catalog: PreferenceCatalog;
  values: ModelSettingsValues;
  disabled?: boolean;
  container?: HTMLElement;
  onChange(scope: ModelSettingsScope, value: ModelPreference): void;
}) {
  const sections = [
    { id: 'global' as const, title: ui('默认') },
    { id: 'decisions' as const, title: ui('判断') },
    { id: 'recommendation' as const, title: ui('推荐') },
    { id: 'connection' as const, title: ui('连线') },
    { id: 'note' as const, title: ui('便笺') },
  ];

  const previewCatalog = { ...catalog, default: resolveModelPreferenceValue(values.global, catalog) };
  return <div className="model-settings-fields">
    <div className="model-settings-columns" aria-hidden="true"><span /><span>{ui('模型')}</span><span>{ui('思考强度')}</span></div>
    {sections.map(({ id, title }) => <section key={id} className="model-settings-section" aria-labelledby={`model-settings-${id}`}>
      <h3 id={`model-settings-${id}`}>{title}</h3>
      <ModelPreferenceControls id={id} title={title} value={values[id]} catalog={previewCatalog} disabled={disabled} container={container}
        allowInherit={id !== 'global'} allowSecond={id !== 'global'} allowLowest={id === 'decisions'} onChange={value => onChange(id, value)} />
    </section>)}
  </div>;
}

/** The same native catalog and controls serve category defaults and individual objects. */
export function ModelPreferenceControls({ id, title, value, catalog, disabled, container, onChange,
  allowInherit = true, allowSecond = false, allowLowest = false, lockInheritedEffort = false,
}: {
  id: string; title: string; value: ModelPreference; catalog: PreferenceCatalog; disabled?: boolean; container?: HTMLElement;
  allowInherit?: boolean; allowSecond?: boolean; allowLowest?: boolean; lockInheritedEffort?: boolean;
  onChange(value: ModelPreference): void;
}) {
  const choices = catalog.groups.flatMap(group => group.models.map(model => ({
    key: JSON.stringify([group.id, model.id]), name: `${group.name ?? group.id} · ${model.name ?? model.id}`,
  })));
    const selection = value.model ? JSON.stringify([value.model.provider, value.model.model]) : '__inherit';
    const selected = preferenceModel(value, catalog);
    const efforts = selected?.reasoning?.efforts ?? [];
    const second = secondReasoningEffort(efforts);
    const secondName = efforts.find(item => item.id === second)?.name ?? second ?? ui('默认');
    const effort = typeof value.effort === 'object' ? JSON.stringify(['effort', value.effort.id]) : `__${value.effort}`;
    const unavailable = !selected;
    const fixedEffort = typeof value.effort === 'object' ? value.effort.id : undefined;
    const unavailableEffort = fixedEffort !== undefined && !efforts.some(item => item.id === fixedEffort);
    const resolved = resolveModelPreferenceValue(value, catalog);
    const actualEffort = resolved.reasoningEffort ?? selected?.reasoning?.defaultEffort;
    const actualEffortName = efforts.find(item => item.id === actualEffort)?.name ?? actualEffort ?? ui('默认');
    const route = value.model ?? catalog.default;
    const providerName = catalog.groups.find(group => group.id === route.provider)?.name ?? route.provider;
    const modelName = selected?.name ?? route.model;
    const modelLabel = value.model ? modelName : ui('跟随默认');
    const effortLabel = value.effort === 'lowest' ? `${ui('最低档')} · ${efforts[0]?.name ?? efforts[0]?.id ?? ui('默认')}` : value.effort === 'second' ? secondName
      : value.effort === 'inherit' ? ui(value.model ? '默认' : '跟随默认')
        : efforts.find(item => item.id === fixedEffort)?.name ?? fixedEffort;
    const issue = unavailable ? ui('模型暂不可用') : unavailableEffort ? ui('思考强度暂不可用') : undefined;
    const issueId = issue ? `model-settings-issue-${id}` : undefined;
    return <>
      <div className="desktop-model-field">
        <Select value={selection} disabled={disabled} onValueChange={key => {
          if (!key || key === selection) return;
          const [provider, model] = key === '__inherit' ? [] : JSON.parse(String(key)) as string[];
          onChange({ model: provider && model ? { provider, model } : null,
            effort: value.effort === 'second' || value.effort === 'lowest' ? value.effort : 'inherit' });
        }}>
          <SelectTrigger id={`model-${id}`} className="desktop-model-trigger desktop-model-select" aria-label={`${title}：${ui('模型')}`}
            title={`${providerName} · ${modelName}`} aria-invalid={unavailable || undefined} aria-describedby={issueId}><SelectValue>{modelLabel}</SelectValue></SelectTrigger>
          <SelectContent className="desktop-model-popover" container={container}><span className="desktop-model-list">
            {allowInherit && <SelectItem value="__inherit" textValue={ui('跟随默认')}>{ui('跟随默认')}</SelectItem>}
            {value.model && unavailable && <SelectItem value={selection} textValue={`${value.model.model} (${ui('暂不可用')})`}>{value.model.model} ({ui('暂不可用')})</SelectItem>}
            {choices.map(item => <SelectItem key={item.key} value={item.key} textValue={item.name}>{item.name}</SelectItem>)}
          </span></SelectContent>
        </Select>
      </div>
      <div className="desktop-model-field">
        <Select value={effort} disabled={disabled || lockInheritedEffort && !value.model} onValueChange={key => {
          if (!key) return;
          onChange({ ...value, effort: key === '__inherit' ? 'inherit' : key === '__second' ? 'second' : key === '__lowest' ? 'lowest' : { id: (JSON.parse(String(key)) as string[])[1]! } });
        }}>
          <SelectTrigger id={`effort-${id}`} className="desktop-model-trigger desktop-model-select" aria-label={`${title}：${ui('思考强度')}`}
            title={value.effort === 'second' ? `${ui('第二档')} · ${secondName}` : actualEffortName}
            aria-invalid={unavailableEffort || undefined} aria-describedby={issueId}><SelectValue>{effortLabel}</SelectValue></SelectTrigger>
          <SelectContent className="desktop-model-popover" container={container}><span className="desktop-model-list">
            <SelectItem value="__inherit" textValue={ui(value.model ? '默认' : '跟随默认')}>{ui(value.model ? '默认' : '跟随默认')}</SelectItem>
            {allowLowest && <SelectItem value="__lowest" textValue={ui('最低档')}>{ui('最低档')} · {efforts[0]?.name ?? efforts[0]?.id ?? ui('默认')}</SelectItem>}
            {allowSecond && <SelectItem value="__second" textValue={`${ui('第二档')} · ${secondName}`}>{ui('第二档')} · {secondName}</SelectItem>}
            {unavailableEffort && <SelectItem value={effort} textValue={`${fixedEffort} (${ui('暂不可用')})`}>{fixedEffort} ({ui('暂不可用')})</SelectItem>}
            {efforts.map(item => <SelectItem key={item.id} value={JSON.stringify(['effort', item.id])} textValue={item.name ?? item.id}>{item.name ?? item.id}</SelectItem>)}
          </span></SelectContent>
        </Select>
      </div>
      {issue && <p id={issueId} className="model-settings-issue" role="alert">{issue}</p>}
    </>;
}
