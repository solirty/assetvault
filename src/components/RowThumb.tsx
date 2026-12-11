import {useEffect, useState, type ComponentType, type SVGProps} from 'react';
import {Avatar} from '@astryxdesign/core/Avatar';
import {Icon} from '@astryxdesign/core/Icon';
import type {DriveItem} from '../api';
import {cachedThumb, isModel, requestThumb, type ThumbSource} from '../viewers/thumbs';

interface Props {
  source: ThumbSource;
  icon: ComponentType<SVGProps<SVGSVGElement>>;
  color: 'accent' | 'secondary';
}

/** Files that may have a picture: images (Drive makes those) and models (we render and store them). */
const wantsThumb = (item: DriveItem) => !item.isFolder && (item.hasThumbnail || isModel(item.name));

/** A file's thumbnail in its list row, or its type icon until there is one. */
export default function RowThumb({source, icon, color}: Props) {
  const {item} = source;
  const [url, setUrl] = useState<string | null>(() => cachedThumb(item) ?? null);

  useEffect(() => {
    if (!wantsThumb(item)) return;
    let cancelled = false;
    const known = cachedThumb(item);
    if (known !== undefined) {
      setUrl(known);
      return;
    }
    void requestThumb(source).then(u => !cancelled && setUrl(u));
    return () => {
      cancelled = true;
    };
    // The source object is rebuilt on every render; the item identifies it.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [item]);

  if (url) return <Avatar src={url} name={item.name} size={32} shape="rounded" tooltip={false} />;
  return <Icon icon={icon} size="sm" color={color} />;
}
