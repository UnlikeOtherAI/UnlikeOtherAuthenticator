import { Avatar } from '../../components/ui/Avatar';
import { useInView } from '../../utils/use-in-view';
import { useObjectUrl } from '../../utils/use-object-url';
import { useUserAvatarQuery } from './admin-queries';

type UserAvatarProps = {
  userId: string;
  label: string;
  size?: 'sm' | 'md';
  eager?: boolean;
};

/**
 * Image-backed avatar for a known user id. The admin avatar endpoint needs the admin
 * bearer, which `<img src>` cannot send, so the bytes are fetched as a blob and rendered
 * from an object URL. Loading and failure both fall back to the initials avatar.
 */
export function UserAvatar({ eager = false, label, size = 'sm', userId }: UserAvatarProps) {
  const { ref, inView } = useInView();
  const avatarQuery = useUserAvatarQuery(eager || inView ? userId : null);
  const src = useObjectUrl(avatarQuery.data);

  return (
    <span ref={ref} className="inline-flex shrink-0">
      <Avatar label={label} size={size} src={src} />
    </span>
  );
}
