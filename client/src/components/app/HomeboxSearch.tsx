import React, { useState } from 'react';
import { useTranslation } from 'react-i18next';
import { ExternalLink, MapPin, Search } from 'lucide-react';
import { api } from '../../lib/api';
import { Button } from '../ui/Button';
import { Input } from '../ui/Input';

// Looks things up in the family's Homebox inventory: where the drill is, how
// many light bulbs are left. The server asks Homebox; its key stays there.
// Each result opens the item in Homebox, in a new tab.

interface HomeboxItem {
    id: string;
    name: string;
    description: string;
    quantity: number | null;
    location: string | null;
    tags: string[];
    url: string;
}

const MAX_QUERY = 100;

interface Props {
    /** Tells the search boxes of a page apart. */
    id: string;
}

const HomeboxSearch: React.FC<Props> = ({ id }) => {
    const { t } = useTranslation(['integrations', 'common']);
    const [text, setText] = useState('');
    const [results, setResults] = useState<HomeboxItem[] | null>(null);
    const [searched, setSearched] = useState('');
    const [searching, setSearching] = useState(false);
    const [failed, setFailed] = useState(false);

    const search = async (event: React.FormEvent) => {
        event.preventDefault();
        const q = text.trim();
        if (!q) return;
        setSearching(true);
        setFailed(false);
        try {
            const res = await api.get<{ success: boolean; data: HomeboxItem[] }>(`/api/integrations/homebox/search?q=${encodeURIComponent(q)}`);
            setResults(Array.isArray(res.data) ? res.data : []);
            setSearched(q);
        } catch {
            setResults(null);
            setFailed(true);
        } finally {
            setSearching(false);
        }
    };

    return (
        <div>
            <form onSubmit={search} role="search" className="flex items-end gap-2">
                <div className="min-w-0 flex-1">
                    <Input
                        id={`${id}-q`}
                        type="search"
                        value={text}
                        maxLength={MAX_QUERY}
                        onChange={(e) => setText(e.target.value)}
                        placeholder={t('integrations:homeboxSearch.placeholder')}
                        aria-label={t('integrations:homeboxSearch.label')}
                    />
                </div>
                <Button type="submit" size="sm" disabled={searching || !text.trim()}>
                    <Search className="h-4 w-4" aria-hidden="true" />
                    {searching ? t('integrations:homeboxSearch.searching') : t('integrations:homeboxSearch.search')}
                </Button>
            </form>

            {failed && (
                <p className="mt-3 text-micro text-danger" role="alert">{t('integrations:homeboxSearch.unreachable')}</p>
            )}

            {results !== null && (
                results.length === 0 ? (
                    <p className="mt-3 text-micro text-muted-foreground" role="status">
                        {t('integrations:homeboxSearch.empty', { query: searched })}
                    </p>
                ) : (
                    <ul className="mt-3 divide-y divide-border rounded-input border border-border bg-card" aria-live="polite">
                        {results.map((item) => (
                            <li key={item.id}>
                                <a
                                    href={item.url}
                                    target="_blank"
                                    rel="noopener noreferrer"
                                    title={t('integrations:homeboxSearch.open')}
                                    className="flex items-center gap-3 px-3 py-2 transition-colors hover:bg-surface-2"
                                >
                                    <div className="min-w-0 flex-1">
                                        <p className="truncate text-caption font-medium text-foreground">{item.name}</p>
                                        <p className="flex flex-wrap items-center gap-x-3 text-micro text-muted-foreground">
                                            {item.location && (
                                                <span className="inline-flex items-center gap-1">
                                                    <MapPin className="h-3 w-3" aria-hidden="true" />
                                                    {item.location}
                                                </span>
                                            )}
                                            {item.quantity !== null && (
                                                <span>{t('integrations:homeboxSearch.quantity', { value: item.quantity })}</span>
                                            )}
                                        </p>
                                    </div>
                                    <ExternalLink className="h-4 w-4 shrink-0 text-muted-foreground" aria-hidden="true" />
                                </a>
                            </li>
                        ))}
                    </ul>
                )
            )}
        </div>
    );
};

export default HomeboxSearch;
