import type { Account, CommitGroup, DateGroup, PlatformSettings, Profile, TimelineItem } from "@devpad/schema/media";

export type {
	CommentPayload,
	CommitGroup,
	CommitPayload,
	DateGroup,
	GitHubRepo,
	Platform,
	PlatformSettings,
	PostPayload,
	PRCommit,
	ProfileRepoVisibility,
	ProfileTimelineResponse,
	ProfileVisibility,
	PullRequestPayload,
	SetRepoVisibilityInput,
	TimelineItem,
	TimelineType,
} from "@devpad/schema/media";

export type Connection = Account;

export type ConnectionWithSettings = Account & {
	settings?: PlatformSettings;
};

export type TimelineEntry = TimelineItem | CommitGroup;

export type TimelineGroup = DateGroup;

export type ProfileSummary = Profile;
