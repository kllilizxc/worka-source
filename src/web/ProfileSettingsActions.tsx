import type { ComponentProps, ReactNode } from 'react';
import { DesktopControl } from './DesktopControl';
import { ModelSettingsControl } from './ModelSettingsControl';
import { MascotAppearanceSettings } from './MascotAppearanceSettings';
import { UsageHistoryControl } from './UsageHistoryControl';

type Props = ComponentProps<typeof DesktopControl> & {
  modelSettingsRequest: number;
  onManageProviders(): void;
  onPublishMascot?: (packId: string) => void;
  updateControl?: ReactNode;
};

export function ProfileSettingsActions({ modelSettingsRequest, onManageProviders, onPublishMascot, updateControl, ...desktop }: Props) {
  return <>
    <DesktopControl {...desktop} />
    <ModelSettingsControl openRequest={modelSettingsRequest} onManageProviders={onManageProviders} onReturnFocus={desktop.onReturnFocus} />
    <MascotAppearanceSettings onReturnFocus={desktop.onReturnFocus} onPublishMascot={onPublishMascot} />
    {updateControl}
    <UsageHistoryControl />
  </>;
}
