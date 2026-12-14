/*
 * Copyright (C) 2012, 2016 DuckDuckGo, Inc.
 *
 * Licensed under the Apache License, Version 2.0 (the "License");
 * you may not use this file except in compliance with the License.
 * You may obtain a copy of the License at
 *
 *     http://www.apache.org/licenses/LICENSE-2.0
 *
 * Unless required by applicable law or agreed to in writing, software
 * distributed under the License is distributed on an "AS IS" BASIS,
 * WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
 * See the License for the specific language governing permissions and
 * limitations under the License.
 */
/* global DEBUG, RELOADER, BUILD_TARGET */

import { onStartup } from './startup';
import setupAtb from './components/setup-atb';
import setupBurn from './components/burn';
import FireButton from './components/fire-button';
import TabTracker from './components/tab-tracking';
import MV3ContentScriptInjection from './components/mv3-content-script-injection';
import EmailAutofill from './components/email-autofill';
import OmniboxSearch from './components/omnibox-search';
import InternalUserDetector from './components/internal-user-detector';
import TDSStorage from './components/tds';
import ToggleReports from './components/toggle-reports';
import TrackersGlobal from './components/trackers';
import DebuggerConnection from './components/debugger-connection';
import Devtools from './components/devtools';
import DNRListeners from './components/dnr-listeners';
import RemoteConfig from './components/remote-config';
import DashboardMessaging from './components/dashboard-messaging';
import initDebugBuild from './devbuild';
import initReloader from './devbuild-reloader';
import tabManager from './tab-manager';
import AbnExperimentMetrics, { setUpTestExperiment } from './components/abn-experiments';
import MessageRouter from './components/message-router';
import RequestBlocklist from './components/request-blocklist';
import { AppUseMetric, SearchMetric, DashboardUseMetric, RefreshMetric } from './metrics';
import { CPMStandaloneMessaging } from './components/cpm-standalone-messaging';
import CookiePromptManagement from './components/cookie-prompt-management';
import NTPMessaging from './components/ntp-messaging';
import NTPActivity from './components/ntp-activity';
import CookiePopupStats from './components/cookie-popup-stats';
import { InjectedMessaging } from './components/injected-messaging';
import { NewTabTrackerStats } from './newtab-tracker-stats';
import { TrackerStats } from './classes/tracker-stats';

// Trigger registration of default message handlers into the shared registry.
import { registerStandardHandlers } from './message-handlers';
registerStandardHandlers();

// NOTE: event listeners must be registered on the first tick of background
// execution, so keep these registrations at the top.
require('./events');
const settings = require('./settings');

// ATB and onboarding events, per build target. Set up as early as possible so that
// the onInstalled listener is registered before FF can drop the event.
// Not included at all in the chromium-embedded build.
if (BUILD_TARGET === 'firefox') {
    setupAtb({ settings });
} else if (BUILD_TARGET === 'chrome') {
    setupAtb({ settings }, { counterMessaging: true, emailInjection: true });
}
if (BUILD_TARGET === 'chrome' || BUILD_TARGET === 'chromium-embedded') {
    require('./dnr-config-rulesets');
}

// Must register on the first tick, before any await, so the browser will wake
// the worker to deliver the event.
if (BUILD_TARGET === 'chromium-embedded') {
    setupBurn();
}

settings.ready().then(() => {
    onStartup();
});

const remoteConfig = new RemoteConfig({ settings });
const abnMetrics = BUILD_TARGET !== 'firefox' ? new AbnExperimentMetrics({ remoteConfig }) : null;
const tds = new TDSStorage({ settings, remoteConfig, abnMetrics });
const devtools = new Devtools({ tds });
const dashboardMessaging = new DashboardMessaging({ settings, tds, tabManager });
/**
 * @type {{
 *  autofill: EmailAutofill?;
 *  dashboardMessaging: DashboardMessaging
 *  omnibox: OmniboxSearch;
 *  fireButton?: FireButton;
 *  internalUser: InternalUserDetector;
 *  tds: TDSStorage;
 *  tabTracking: TabTracker;
 *  toggleReports: ToggleReports;
 *  trackers: TrackersGlobal;
 *  remoteConfig: RemoteConfig;
 *  abnMetrics: AbnExperimentMetrics?;
 *  messaging: MessageRouter;
 * }}
 */
const components = {
    dashboardMessaging,
    omnibox: new OmniboxSearch(),
    internalUser: new InternalUserDetector({ settings }),
    tabTracking: new TabTracker({ tabManager, devtools, abnMetrics }),
    tds,
    toggleReports: new ToggleReports({ dashboardMessaging }),
    trackers: new TrackersGlobal({ tds }),
    debugger: new DebuggerConnection({ tds, devtools }),
    devtools,
    remoteConfig,
    abnMetrics,
    messaging: new MessageRouter(),
};

// Excluded on embedded build
if (BUILD_TARGET === 'chrome' || BUILD_TARGET === 'firefox') {
    components.autofill = new EmailAutofill({ settings });
}

// Chrome-only components
if (BUILD_TARGET === 'chrome') {
    components.metrics = [
        new AppUseMetric({ abnMetrics }),
        new SearchMetric({ abnMetrics }),
        new DashboardUseMetric({ abnMetrics, messaging: components.messaging }),
        new RefreshMetric({
            abnMetrics,
            tabTracking: components.tabTracking,
        }),
    ];
    components.fireButton = new FireButton({ settings, tabManager });
    setUpTestExperiment(abnMetrics);
}

if (BUILD_TARGET === 'chrome' || BUILD_TARGET === 'chromium-embedded') {
    // MV3-only components
    components.scriptInjection = new MV3ContentScriptInjection();
    components.dnrListeners = new DNRListeners({ settings, tds });
    const cpmMessaging = new CPMStandaloneMessaging({ remoteConfig });
    components.cpm = new CookiePromptManagement({ cpmMessaging });
    components.dashboardMessaging.cpm = components.cpm;
} else {
    // MV2-only components
    components.requestBlocklist = new RequestBlocklist();
}

if (BUILD_TARGET === 'chromium-embedded') {
    // The New Tab Page (chrome_url_overrides in the manifest), its tracker stats,
    // cookie pop-up stats and activity feed.
    const newTabTrackerStats = new NewTabTrackerStats(new TrackerStats());
    // the dev-build debugging API (dbg.ntts) reads the singleton
    NewTabTrackerStats.shared = newTabTrackerStats;
    const statsRestored = newTabTrackerStats.restoreFromStorage();
    statsRestored.then(() => newTabTrackerStats.registerDataCollection());
    components.ntpActivity = new NTPActivity();
    components.cookiePopupStats = new CookiePopupStats();
    components.ntpMessaging = new NTPMessaging({
        settings,
        newTabTrackerStats,
        statsRestored,
        ntpActivity: components.ntpActivity,
        cpm: components.cpm,
        cookiePopupStats: components.cookiePopupStats,
        cookiePopupStatsEnabled: async () => {
            if (!remoteConfig.config) {
                await remoteConfig.allLoadingFinished;
            }
            return remoteConfig.isSubFeatureEnabled('htmlNewTabPage', 'autoconsentStats');
        },
    });
    components.injectedMessaging = new InjectedMessaging();
}
console.log(new Date(), 'Loaded components:', components);
// @ts-ignore
self.components = components;

// Optional features controlled by build flags.
// If these flags are set to false, the whole function is tree-shaked from the build.
DEBUG && initDebugBuild();
RELOADER && initReloader();
