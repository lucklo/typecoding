import { UserProfile as UserProfileType } from "@monkeytype/schemas/users";

// SPDX-License-Identifier: AGPL-3.0-only
import preview from "#.storybook/preview";

import { UserProfile } from "../../src/ts/components/pages/profile/UserProfile";

const baseProfile: UserProfileType = {
  uid: "user123",
  name: "monkeytyper",
  addedAt: 1700000000000,
  isPremium: false,
  banned: false,
  lbOptOut: false,
  codeStats: {
    typedTokens: 18420,
    typedLines: 3120,
    totalTokens: 95000,
    totalLines: 16000,
    filesCompleted: 12,
    bundlesCompleted: 2,
    codebases: [
      {
        language: "go",
        codebase: "kubernetes",
        typedTokens: 14200,
        totalTokens: 80000,
        typedLines: 2400,
        totalLines: 13000,
        filesCompleted: 9,
        bundlesCompleted: 2,
        completedBundleIds: ["scheduler-core", "kubelet-lifecycle"],
      },
      {
        language: "rust",
        codebase: "ripgrep",
        typedTokens: 4220,
        totalTokens: 15000,
        typedLines: 720,
        totalLines: 3000,
        filesCompleted: 3,
        bundlesCompleted: 0,
        completedBundleIds: [],
      },
    ],
  },
  details: {
    bio: "Just a monkey typing away",
    keyboard: "Custom 65%",
    socialProfiles: {
      twitter: "monkeytyper",
      github: "monkeytyper",
      website: "https://example.com",
    },
  },
  // this is styled using global styles so it wont show up correctly in storybook
  // testActivity: {
  //   testsByDays: [null, 2, 5, null, 3, 8, 12],
  //   lastDay: 1700000000000,
  // },
  inventory: {
    badges: [{ id: 1, selected: true }],
  },
};

const meta = preview.meta({
  title: "Pages/UserProfile",
  component: UserProfile,
  parameters: {
    layout: "padded",
  },
  tags: ["autodocs"],
});

export const Default = meta.story({
  args: {
    profile: baseProfile,
  },
});

export const AccountPage = meta.story({
  args: {
    profile: baseProfile,
    isAccountPage: true,
  },
});

export const Banned = meta.story({
  args: {
    profile: {
      ...baseProfile,
      banned: true,
      details: undefined,
      inventory: undefined,
    },
  },
});

export const LbOptOut = meta.story({
  args: {
    profile: {
      ...baseProfile,
      lbOptOut: true,
    },
  },
});

export const NoCode = meta.story({
  args: {
    profile: {
      ...baseProfile,
      codeStats: {
        typedTokens: 0,
        typedLines: 0,
        totalTokens: 0,
        totalLines: 0,
        filesCompleted: 0,
        bundlesCompleted: 0,
        codebases: [],
      },
    },
  },
});

export const Premium = meta.story({
  args: {
    profile: {
      ...baseProfile,
      isPremium: true,
    },
  },
});
