import type { ReactNode } from 'react';

export function CompactFeatureCard({ title, related, status, summary }: {
    title: ReactNode;
    related?: ReactNode;
    status: ReactNode;
    summary?: string;
}) {
    return <article className="feature-card-compact">
        <div className="compact-feature-card-head">
            <div className="card-header-compact">
                <div className="compact-feature-title-row">{title}{related}</div>
                <div className="compact-feature-meta">
                    {status}
                    {summary && <div className="feature-summary" title={summary}>{summary}</div>}
                </div>
            </div>
        </div>
    </article>;
}

export function FeatureHeading({ title, status, summary, children }: {
    title: ReactNode;
    status: ReactNode;
    summary?: string;
    children?: ReactNode;
}) {
    return <div className="card-header-main">
        <div className="feature-title-row">
            <h2 className="feature-title">{title}</h2>
            {status}
        </div>
        {summary && <div className="feature-summary">{summary}</div>}
        {children}
    </div>;
}
