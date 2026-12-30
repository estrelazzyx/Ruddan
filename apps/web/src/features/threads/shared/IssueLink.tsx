import type { LinkedIssue } from '../../../lib/transport.ts';

export const providers = { github: 'GitHub', gitlab: 'GitLab', jira: 'Jira', linear: 'Linear' };
export function IssueLink({ issue }: { issue: LinkedIssue }) {
  return <a href={issue.url} target="_blank" rel="noopener noreferrer" title={issue.url}>
    {providers[issue.provider]} · {issue.key} ↗
  </a>;
}
