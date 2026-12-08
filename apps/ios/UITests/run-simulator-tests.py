#!/usr/bin/env python3
"""Bounded native UI tests in a new simulator; never reuse a personal app/profile."""
import argparse
import json
import plistlib
import shutil
import subprocess
import uuid
from pathlib import Path


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--device-type", default="com.apple.CoreSimulator.SimDeviceType.iPhone-17-Pro")
    parser.add_argument("--runtime", help="Installed iOS runtime identifier; defaults to the newest available iOS runtime")
    parser.add_argument("--appearance", choices=["light", "dark"], default="light")
    parser.add_argument("--orientation", choices=["portrait", "landscape"], default="portrait")
    parser.add_argument("--suite", choices=["recovery", "owners", "owners-geometry", "pairing-recovery", "cloud", "mini-window", "notification-reply"], default="recovery")
    parser.add_argument("--output", help="New directory for logs, DerivedData, xcresult and screenshots")
    args = parser.parse_args()
    root = Path(__file__).resolve().parents[3]
    run_id = uuid.uuid4().hex[:12]
    output = Path(args.output).resolve() if args.output else root / ".verification" / "ios-ui" / run_id
    output.mkdir(parents=True, exist_ok=False)
    identifier = "dev.worka.mobile.uitest." + run_id
    simulator = None
    server = None

    def run(command, phase):
        print(phase, flush=True)
        with (output / (phase + ".log")).open("w") as log:
            subprocess.run(command, cwd=root, stdout=log, stderr=subprocess.STDOUT, check=True)

    try:
        runtime = args.runtime
        if not runtime:
            runtimes = json.loads(subprocess.check_output(["xcrun", "simctl", "list", "runtimes", "--json"]))["runtimes"]
            available = [
                value for value in runtimes
                if value.get("isAvailable")
                and value["identifier"].startswith("com.apple.CoreSimulator.SimRuntime.iOS-")
                and (not value.get("supportedDeviceTypes") or any(item.get("identifier") == args.device_type for item in value["supportedDeviceTypes"]))
            ]
            if not available:
                raise RuntimeError("No installed iOS simulator runtime compatible with " + args.device_type)
            runtime = max(available, key=lambda value: tuple(int(n) for n in value["version"].split(".")))["identifier"]
        simulator = subprocess.check_output(["xcrun", "simctl", "create", "Worka iOS UI Tests " + run_id, args.device_type, runtime], text=True).strip()
        uuid.UUID(simulator)
        run(["xcrun", "simctl", "boot", simulator], "simulator-boot")
        run(["xcrun", "simctl", "bootstatus", simulator, "-b"], "simulator-ready")
        run(["xcrun", "simctl", "ui", simulator, "appearance", args.appearance], "appearance")
        asset = output / "native-shell.js"
        run(["bun", "build", "src/web/native-shell.ts", "--target", "browser", "--outfile", str(asset)], "bridge-build")
        fixture = ["node", "apps/ios/UITests/fixture-server.mjs", str(asset)]
        if args.suite in ["owners", "owners-geometry", "pairing-recovery", "cloud", "notification-reply"]:
            run(["bun", "build", "src/web/owner-navigation-adapter.ts", "--target", "browser", "--external", "*ui-copy", "--outfile", str(output / "owner-navigation.js")], "owner-bridge-build")
            fixture_source = "apps/ios/UITests/cloud-fixture.ts" if args.suite == "cloud" else "apps/ios/UITests/owner-fixture.ts"
            run(["bun", "build", fixture_source, "--target", "node", "--outfile", str(output / "owner-fixture.mjs")], "owner-fixture-build")
            fixture = ["node", str(output / "owner-fixture.mjs"), str(output)]
        with (output / "fixture-stderr.log").open("w") as error_log:
            server = subprocess.Popen(fixture, cwd=root, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, stderr=error_log, text=True)
            owners = json.loads(server.stdout.readline())
            origin = owners["origin"]
            (output / "fixture.json").write_text(json.dumps({"origin": origin, "appIdentifier": identifier, "simulator": simulator}, indent=2) + "\n")
            derived = output / "DerivedData"
            run(["xcodebuild", "-project", "apps/ios/WorkaMobile.xcodeproj", "-scheme", "WorkaMobile", "-configuration", "Debug", "-sdk", "iphonesimulator", "-destination", "platform=iOS Simulator,id=" + simulator, "-derivedDataPath", str(derived), "-jobs", "2", "WORKA_APP_BUNDLE_IDENTIFIER=" + identifier, "CODE_SIGN_IDENTITY=-", "build-for-testing"], "test-build")
            plan = next((derived / "Build" / "Products").glob("*.xctestrun"))
            configuration = plistlib.loads(plan.read_bytes())
            targets = [value for value in configuration.values() if isinstance(value, dict) and value.get("IsUITestBundle")]
            for test_configuration in configuration.get("TestConfigurations", []):
                targets.extend(test_configuration.get("TestTargets", []))
            if not targets:
                raise RuntimeError("No compiled native UI test target")
            for target in targets:
                target.setdefault("EnvironmentVariables", {}).update({"WORKA_IOS_FIXTURE_ORIGIN": origin, "WORKA_IOS_FIXTURE_APP_ID": identifier, "WORKA_IOS_FIXTURE_ORIENTATION": args.orientation})
                if "cloudOrigin" in owners:
                    target["EnvironmentVariables"]["WORKA_IOS_FIXTURE_CLOUD_ORIGIN"] = owners["cloudOrigin"]
                if "portalOrigin" in owners:
                    target["EnvironmentVariables"]["WORKA_IOS_FIXTURE_PORTAL_ORIGIN"] = owners["portalOrigin"]
            plan.write_bytes(plistlib.dumps(configuration))
            results = output / "results.xcresult"
            try:
                suite = "OwnerNavigationUITests/testPairingChromeGeometryAtAdmission" if args.suite == "owners-geometry" else "CloudEntryUITests" if args.suite == "cloud" else "OwnerNavigationUITests/testInterruptedFirstPairingRestoresAdmissionImmediately" if args.suite == "pairing-recovery" else "OwnerNavigationUITests/testTwoOwnersUseRealPairingAndRetainSelectionAcrossRecovery" if args.suite == "owners" else "RecoveryUITests"
                if args.suite == "mini-window":
                    suite = "RecoveryUITests/testFMiniWindowBridgeAndBackgroundTransition"
                elif args.suite == "notification-reply":
                    suite = "OwnerNavigationUITests/testSystemNotificationTextReplyReturnsToItsConversation"
                run(["xcodebuild", "-xctestrun", str(plan), "-destination", "platform=iOS Simulator,id=" + simulator, "-parallel-testing-enabled", "NO", "-maximum-concurrent-test-simulator-destinations", "1", "-only-testing:WorkaMobileUITests/" + suite, "-resultBundlePath", str(results), "test-without-building"], "ui-tests")
            finally:
                if results.exists():
                    with (output / "test-summary.json").open("w") as summary:
                        subprocess.run(["xcrun", "xcresulttool", "get", "test-results", "summary", "--path", str(results), "--format", "json"], stdout=summary, check=True)
                    run(["xcrun", "xcresulttool", "export", "attachments", "--path", str(results), "--output-path", str(output / "attachments")], "export-attachments")
        print("Native UI evidence: " + str(output), flush=True)
    finally:
        if simulator and args.suite == "cloud":
            # This test-only file contains cookie metadata, never cookie values.
            try:
                container = Path(subprocess.check_output(["xcrun", "simctl", "get_app_container", simulator, identifier, "data"], text=True, stderr=subprocess.DEVNULL).strip())
                metadata = container / "Library" / "Application Support" / "synthetic-cloud-cookie-metadata.json"
                if metadata.is_file():
                    shutil.copyfile(metadata, output / "synthetic-cloud-cookie-metadata.json")
            except (OSError, subprocess.CalledProcessError):
                pass
        if server:
            server.terminate()
            try:
                server.wait(timeout=10)
            except subprocess.TimeoutExpired:
                server.kill(); server.wait(timeout=10)
        if simulator:
            # This UUID was created by this process. No device enumeration,
            # personal simulator, production bundle or credential is removed.
            subprocess.run(["xcrun", "simctl", "shutdown", simulator], stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, timeout=30)
            subprocess.run(["xcrun", "simctl", "delete", simulator], check=True, timeout=30)


if __name__ == "__main__":
    main()
