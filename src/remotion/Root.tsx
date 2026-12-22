import React from 'react';
import { Composition } from 'remotion';
import { MainComposition, CompositionProps } from './Composition';

export const RemotionRoot: React.FC = () => {
  return (
    <Composition
      id="CueTwin"
      component={MainComposition}
      durationInFrames={300}
      fps={30}
      width={1920}
      height={1080}
      defaultProps={
        {
          clips: [],
          assets: [],
          background: '#0b0f14',
        } satisfies CompositionProps
      }
    />
  );
};
