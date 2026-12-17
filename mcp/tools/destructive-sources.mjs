// Substrate list for destructive-class matching. Plain lowercase strings only.
// Add entries here when a new destructive pattern is needed; destructive.mjs
// maps matches to human-readable names.
// NOTE: patterns are chosen to avoid common-command false positives. 'dd if='
// and 'dd of=' instead of bare 'dd ' (which matched 'git add ').
export function toPairs() {
  return [
    'rd /s',
    'rmdir /s',
    'del /f',
    'erase /f',
    'del /s',
    'erase /s',
    'rm -rf',
    'rm -fr',
    'rm -r -f',
    'rm --recursive',
    'format ',
    'cipher /w',
    'sdelete',
    'shred',
    'push --force',
    'push -f ',
    'reset --hard',
    'clean -fd',
    'clean -xdf',
    'clean -f -d',
    'dd if=',
    'dd of=',
    'mkfs.',
    'truncate -s',
    'remove-item -force',
    'remove-item -recurse',
    'remove-item -confirm',
    'move-item -force',
  ];
}
