import type { GitFile, GitFileDiffResult, GitRequest } from '@shared/types/git';
import { useEffect, useState } from 'react';

export interface CommitData {
  files: GitFile[];
  filesLoading: boolean;
  filesError: string | null;
  diff: GitFileDiffResult | null;
  diffLoading: boolean;
}

/**
 * 按需读取一个提交的改动文件与其中某个文件的 diff。
 *
 * 结果按 key（提交 hash / hash + 文件路径）记：换了提交或文件时，旧结果在渲染期
 * 就不再被采用，不会把上一个提交的内容短暂显示在新选中下。只在选中了提交/文件后
 * 才发请求，不在渲染期做 IO，也不逐行调用 git。
 */
export function useCommitData(
  request: GitRequest,
  hash: string | null,
  path: string | null
): CommitData {
  const filesKey = hash ?? '';
  const [filesState, setFilesState] = useState<{
    key: string;
    files: GitFile[];
    error: string | null;
    loading: boolean;
  }>({ key: '', files: [], error: null, loading: false });

  useEffect(() => {
    if (!hash) return;
    let alive = true;
    setFilesState({ key: filesKey, files: [], error: null, loading: true });
    void window.electronAPI.git
      .commitFiles({ ...request, hash })
      .then((result) => {
        if (!alive) return;
        setFilesState(
          result.ok
            ? { key: filesKey, files: result.files, error: null, loading: false }
            : { key: filesKey, files: [], error: result.error, loading: false }
        );
      })
      .catch(() => {
        if (alive)
          setFilesState({
            key: filesKey,
            files: [],
            error: 'Could not load the changed files.',
            loading: false,
          });
      });
    return () => {
      alive = false;
    };
  }, [request, hash, filesKey]);

  const diffKey = hash && path ? `${hash}\0${path}` : '';
  const [diffState, setDiffState] = useState<{
    key: string;
    diff: GitFileDiffResult | null;
    loading: boolean;
  }>({ key: '', diff: null, loading: false });

  useEffect(() => {
    if (!hash || !path) return;
    let alive = true;
    setDiffState({ key: diffKey, diff: null, loading: true });
    void window.electronAPI.git
      .commitDiff({ ...request, hash, path })
      .then((result) => {
        if (alive) setDiffState({ key: diffKey, diff: result, loading: false });
      })
      .catch(() => {
        if (alive)
          setDiffState({
            key: diffKey,
            diff: { ok: false, error: 'Could not load the diff.' },
            loading: false,
          });
      });
    return () => {
      alive = false;
    };
  }, [request, hash, path, diffKey]);

  const filesFresh = filesKey !== '' && filesState.key === filesKey;
  const diffFresh = diffKey !== '' && diffState.key === diffKey;
  return {
    files: filesFresh ? filesState.files : [],
    filesLoading: filesKey !== '' && (!filesFresh || filesState.loading),
    filesError: filesFresh ? filesState.error : null,
    diff: diffFresh ? diffState.diff : null,
    diffLoading: diffKey !== '' && (!diffFresh || diffState.loading),
  };
}
