import { useCallback, useEffect, useState } from 'react';
import { api } from './api';
import { LibraryView } from './components/LibraryView';
import { PlayerView } from './components/PlayerView';
import type { EngineStatus, Playlist, Song } from './types';

export function App() {
  const [songs, setSongs] = useState<Song[]>([]);
  const [playlists, setPlaylists] = useState<Playlist[]>([]);
  const [engineStatus, setEngineStatus] = useState<EngineStatus | null>(null);
  const [activeSong, setActiveSong] = useState<Song | null>(null);
  const [theme, setTheme] = useState<'dark' | 'light'>(() => {
    const saved = localStorage.getItem('ds-theme');
    return saved === 'light' ? 'light' : 'dark';
  });

  useEffect(() => {
    document.documentElement.dataset.theme = theme;
    localStorage.setItem('ds-theme', theme);
  }, [theme]);

  const refreshAll = useCallback(async () => {
    const [songRes, plRes, engRes] = await Promise.all([
      api.listSongs(),
      api.listPlaylists(),
      api.engines(),
    ]);
    setSongs(songRes.items);
    setPlaylists(plRes.items);
    setEngineStatus(engRes);
  }, []);

  useEffect(() => {
    void refreshAll();
  }, [refreshAll]);

  const toggleTheme = () => setTheme((t) => (t === 'dark' ? 'light' : 'dark'));

  if (activeSong) {
    return (
      <PlayerView
        song={activeSong}
        theme={theme}
        onToggleTheme={toggleTheme}
        onBack={() => {
          setActiveSong(null);
          void refreshAll();
        }}
        onSongUpdated={refreshAll}
      />
    );
  }

  return (
    <LibraryView
      songs={songs}
      playlists={playlists}
      engineStatus={engineStatus}
      theme={theme}
      onToggleTheme={toggleTheme}
      onOpenSong={(s) => setActiveSong(s)}
      onRefresh={refreshAll}
    />
  );
}

export default App;
