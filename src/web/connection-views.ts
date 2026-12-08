import { lazy } from 'react';

const load = () => import('./ConnectedDesktopPanel');
export const ConnectedDesktopPanel = lazy(() => load().then(module => ({ default: module.ConnectedDesktopPanel })));
export const ConnectedDesktopManager = lazy(() => load().then(module => ({ default: module.ConnectedDesktopManager })));
export const ConnectionChoices = lazy(() => load().then(module => ({ default: module.ConnectionChoices })));
export const FirstConnectionWizard = lazy(() => load().then(module => ({ default: module.FirstConnectionWizard })));
export const NewDesktopLocationSelector = lazy(() => load().then(module => ({ default: module.NewDesktopLocationSelector })));
