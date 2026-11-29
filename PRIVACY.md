# Precedent privacy policy

Effective: 29 November 2026

Precedent is an Atlassian Forge app for Jira and Confluence. It runs entirely on Atlassian's platform: there are no external servers, third-party services or analytics.

## What Precedent reads
On the site where it is installed, Precedent reads Confluence pages and Jira work items (descriptions and comments) to find decisions your team has recorded and to check new work items against them.

## What Precedent stores
In the app's Atlassian-hosted storage (Forge SQL and Forge Key-Value Store) for your site:
- decision text and short verbatim excerpts from the source page or work item, with links to the source;
- Atlassian account IDs of decision owners and authors, and of people who acknowledge or dismiss a conflict;
- justifications people enter when they acknowledge, supersede or dismiss a conflict, and an audit trail of these actions;
- app settings and daily usage counters.

Precedent does not store names, email addresses or avatars. Display names are fetched from Atlassian when they are shown.

## AI processing
Decision text and work item text are processed by Forge LLMs, Atlassian-hosted language models, to structure decisions and check work items. This processing stays on Atlassian's platform. Precedent does not send content to any other AI provider.

## Who can see the data
Precedent only shows decision content to people who can view the source page or work item in Jira or Confluence. Teamwork Graph data (owners, teams) is read as the signed-in user and respects their permissions.

## Data location and retention
Data is stored with your Atlassian site and follows its data residency. It stays until the app is uninstalled. After uninstallation, Atlassian deletes the app's data according to the Forge hosted-storage data lifecycle (28 days).

## Contact
Questions or deletion requests: https://github.com/Sak3th2004/Precedent/issues
