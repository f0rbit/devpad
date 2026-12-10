import type { Account, CommitGroup, DateGroup, MediaConnection, Profile, TimelineItem } from "@devpad/schema/media";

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
	ProfileStats,
	ProfileTimelineResponse,
	ProfileVisibility,
	PullRequestPayload,
	SetRepoVisibilityInput,
	TimelineItem,
	TimelineType,
} from "@devpad/schema/media";

export type Connection = Account;

export type ConnectionWithSettings = MediaConnection;

export type TimelineEntry = TimelineItem | CommitGroup;

export type TimelineGroup = DateGroup;

export type ProfileSummary = Profile;
