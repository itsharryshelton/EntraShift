import { describe, expect, it } from 'vitest';
import { render, screen } from '@testing-library/react';
import { Card } from './Card';
import { StatusCard } from './StatusCard';
import { StatusBadge } from './Badge';
import { WorkloadPill } from './WorkloadPill';

describe('Card', () => {
  it('renders the title as a heading that names the section', () => {
    render(
      <Card title="Throughput" headingLevel={3}>
        body
      </Card>,
    );
    expect(screen.getByRole('heading', { level: 3, name: 'Throughput' })).toBeInTheDocument();
    expect(screen.getByRole('region', { name: 'Throughput' })).toBeInTheDocument();
  });
});

describe('StatusCard', () => {
  it('leads with the tenant display name and keeps IDs in the details', () => {
    render(
      <StatusCard
        role="source"
        status="connected"
        displayName="Contoso Ltd"
        tenantId="72f988bf-86f1-41af-91ab-2d7cd011db47"
        clientId="c1"
      />,
    );
    const heading = screen.getByRole('heading', { level: 2 });
    expect(heading).toHaveAccessibleName('Source · Contoso Ltd');
    expect(screen.getByRole('region', { name: 'Source · Contoso Ltd' })).toBeInTheDocument();
    expect(screen.getByText('72f988bf-86f1-41af-91ab-2d7cd011db47').tagName).toBe('DD');
  });

  it('falls back to the tenant ID when the name is unknown', () => {
    render(<StatusCard role="destination" status="connected" displayName={null} tenantId="fabrikam.com" />);
    expect(screen.getByRole('heading', { level: 2 })).toHaveAccessibleName('Destination · fabrikam.com');
  });

  it('says what to add when disconnected', () => {
    render(<StatusCard role="source" status="disconnected" />);
    expect(screen.getByRole('heading', { level: 2 })).toHaveAccessibleName('Source tenant');
    expect(
      screen.getByText(/No source tenant connected\. Add the App Registration's tenant ID, client ID and secret\./),
    ).toBeInTheDocument();
  });
});

describe('Badge / WorkloadPill', () => {
  it('uses static glyphs for in-flight statuses (no spinner)', () => {
    const { container } = render(<StatusBadge status="running" />);
    expect(container.querySelector('.lucide-play')).not.toBeNull();
    expect(container.querySelector('.lucide-loader-circle, .lucide-loader-2, .animate-spin')).toBeNull();
  });

  it('renders a static workload as a quiet label and the interactive one as a switch', () => {
    const { rerender, container } = render(<WorkloadPill workload="exchange" active />);
    expect(container.querySelector('.workload-label')).toHaveTextContent('Exchange');
    expect(container.querySelector('.workload-pill')).toBeNull();
    rerender(<WorkloadPill workload="exchange" active onToggle={() => undefined} />);
    expect(screen.getByRole('switch', { name: 'Exchange workload' })).toHaveAttribute('aria-checked', 'true');
  });
});
