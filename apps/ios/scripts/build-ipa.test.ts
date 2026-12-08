import { describe, expect, test } from 'bun:test';
import { zipSync } from 'fflate';
import { buildAltStoreSource, buildReleasePublishCommands, parseBuildIpaArgs, verifyIpaArchive } from './build-ipa';

describe('build-ipa SideStore packaging helpers', () => {
  test('parses arguments, publish-repo defaults, and normalizes base URL', () => {
    const parsed = parseBuildIpaArgs(
      ['--out', 'artifacts/custom-ios', '--version', '0.3.44', '--build-number', '7', '--base-url', 'https://example.com/worka-ios/'],
      '/repo',
    );
    expect(parsed).toEqual({
      outDir: '/repo/artifacts/custom-ios',
      configuration: 'Release',
      version: '0.3.44',
      buildNumber: '7',
      bundleId: 'dev.worka.mobile',
      baseUrl: 'https://example.com/worka-ios',
      servePort: undefined,
      publishRepo: undefined,
      publishTag: 'ios-sidestore',
    });

    const ghParsed = parseBuildIpaArgs(['--publish-repo', 'example/releases', '--build-number', '1'], '/repo');
    expect(ghParsed.baseUrl).toBe('https://github.com/example/releases/releases/download/ios-sidestore');
    expect(() => parseBuildIpaArgs(['--base-url', 'https://user:secret@example.com/ios'], '/repo')).toThrow();
    expect(() => parseBuildIpaArgs(['--tag', 'v0.3.44'], '/repo')).toThrow(/Desktop release tag/);
  });

  test('publishes iOS releases with --latest=false so Desktop /releases/latest stays intact', () => {
    const createCmds = buildReleasePublishCommands(
      false,
      'kllilizxc/worka-releases',
      'ios-sidestore',
      '0.3.45',
      '0123456789abcdef0123456789abcdef01234567',
      ['/tmp/WorkaMobile.ipa', '/tmp/altstore-source.json'],
    );
    expect(createCmds).toHaveLength(1);
    expect(createCmds[0]).toContain('--latest=false');
    expect(createCmds[0]).toContain('Worka iOS (0.3.45)');

    const updateCmds = buildReleasePublishCommands(
      true,
      'kllilizxc/worka-releases',
      'ios-sidestore',
      '0.3.45',
      '0123456789abcdef0123456789abcdef01234567',
      ['/tmp/WorkaMobile.ipa'],
    );
    expect(updateCmds).toHaveLength(2);
    expect(updateCmds[0]).toContain('--clobber');
    expect(updateCmds[1]).toContain('--latest=false');
  });

  test('emits SideStore Source.swift & AppPermission.swift compatible JSON', () => {
    const source = buildAltStoreSource({
      baseUrl: 'https://example.com/sidestore/',
      bundleIdentifier: 'dev.worka.mobile',
      version: '0.3.44',
      buildNumber: '3',
      isoDate: '2026-11-23T02:30:00Z',
      ipaFileName: 'WorkaMobile.ipa',
      iconFileName: 'icon.png',
      size: 2456789,
      minOSVersion: '17.0',
      tintColor: '#2563eb',
    });

    expect(source.sourceURL).toBe('https://example.com/sidestore/altstore-source.json');
    expect(source.iconURL).toBe('https://example.com/sidestore/icon.png');
    const app = source.apps[0]!;
    expect(app.bundleIdentifier).toBe('dev.worka.mobile');
    expect(app.versionDate).toBe('2026-11-23T02:30:00Z');
    expect(app.appPermissions.entitlements).toEqual(['com.apple.security.application-groups']);
    expect(Object.keys(app.appPermissions.privacy)).toContain('NSCameraUsageDescription');
    expect(app.versions).toEqual([
      {
        version: '0.3.44',
        buildVersion: '3',
        date: '2026-11-23T02:30:00Z',
        localizedDescription: 'Worka 0.3.44 (build 3)',
        downloadURL: 'https://example.com/sidestore/WorkaMobile.ipa',
        size: 2456789,
        minOSVersion: '17.0',
      },
    ]);
  });

  test('verifies ad-hoc Payload entries (including WorkaWidgetExtension.appex) and rejects __MACOSX or embedded.mobileprovision', () => {
    const valid = zipSync({
      'Payload/WorkaMobile.app/Info.plist': new Uint8Array([1, 2]),
      'Payload/WorkaMobile.app/WorkaMobile': new Uint8Array([3, 4]),
      'Payload/WorkaMobile.app/Assets.car': new Uint8Array([5, 6]),
      'Payload/WorkaMobile.app/_CodeSignature/CodeResources': new Uint8Array([9, 10]),
      'Payload/WorkaMobile.app/PlugIns/WorkaWidgetExtension.appex/Info.plist': new Uint8Array([11, 12]),
      'Payload/WorkaMobile.app/PlugIns/WorkaWidgetExtension.appex/WorkaWidgetExtension': new Uint8Array([13, 14]),
      'Payload/WorkaMobile.app/PlugIns/WorkaWidgetExtension.appex/_CodeSignature/CodeResources': new Uint8Array([15, 16]),
    });
    expect(() => verifyIpaArchive(valid)).not.toThrow();

    const missingWidget = zipSync({
      'Payload/WorkaMobile.app/Info.plist': new Uint8Array([1, 2]),
      'Payload/WorkaMobile.app/WorkaMobile': new Uint8Array([3, 4]),
      'Payload/WorkaMobile.app/Assets.car': new Uint8Array([5, 6]),
      'Payload/WorkaMobile.app/_CodeSignature/CodeResources': new Uint8Array([9, 10]),
    });
    expect(() => verifyIpaArchive(missingWidget)).toThrow(/WorkaWidgetExtension\.appex/);

    const macosJunk = zipSync({
      'Payload/WorkaMobile.app/Info.plist': new Uint8Array([1]),
      'Payload/WorkaMobile.app/WorkaMobile': new Uint8Array([2]),
      'Payload/WorkaMobile.app/Assets.car': new Uint8Array([3]),
      'Payload/WorkaMobile.app/_CodeSignature/CodeResources': new Uint8Array([5]),
      'Payload/WorkaMobile.app/PlugIns/WorkaWidgetExtension.appex/Info.plist': new Uint8Array([11]),
      'Payload/WorkaMobile.app/PlugIns/WorkaWidgetExtension.appex/WorkaWidgetExtension': new Uint8Array([13]),
      'Payload/WorkaMobile.app/PlugIns/WorkaWidgetExtension.appex/_CodeSignature/CodeResources': new Uint8Array([15]),
      '__MACOSX/Payload/._Info.plist': new Uint8Array([6]),
    });
    expect(() => verifyIpaArchive(macosJunk)).toThrow(/AppleDouble/);
  });
});
