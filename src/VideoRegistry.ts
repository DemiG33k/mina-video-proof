import {
  Field,
  SmartContract,
  state,
  State,
  method,
  MerkleWitness,
  Struct,
  PublicKey,
} from 'o1js';

// Height 8 = holds up to 256 registered videos in v1
export class RegistryWitness extends MerkleWitness(8) {}

// Height 10 = holds up to 1,024 frame hashes per video (~17 mins at 1 fps)
export class FrameWitness extends MerkleWitness(10) {}

export class VideoRegisteredEvent extends Struct({
  videoRoot: Field,
  creator: PublicKey,
  index: Field,
}) {}

export class VideoRegistry extends SmartContract {
  @state(Field) registryRoot = State<Field>();
  @state(Field) videoCount = State<Field>();

  events = {
    'video-registered': VideoRegisteredEvent,
  };

  init() {
    super.init();
  }

  @method async initializeRoot(emptyTreeRoot: Field) {
    this.registryRoot.getAndRequireEquals().assertEquals(Field(0));
    this.registryRoot.set(emptyTreeRoot);
  }

  @method async registerVideo(videoRoot: Field, witness: RegistryWitness) {
    const currentRoot = this.registryRoot.getAndRequireEquals();
    const currentIndex = this.videoCount.getAndRequireEquals();

    // 1. Prove the target slot in the registry tree is currently empty
    witness.calculateRoot(Field(0)).assertEquals(currentRoot);

    // 2. Prove the witness index matches the next sequential videoCount
    witness.calculateIndex().assertEquals(currentIndex);

    // 3. Store the updated registry root and increment count
    const newRoot = witness.calculateRoot(videoRoot);
    this.registryRoot.set(newRoot);
    this.videoCount.set(currentIndex.add(1));

    // 4. Emit an on-chain event for the browser extension / indexer
    const creator = this.sender.getAndRequireSignature();
    this.emitEvent(
      'video-registered',
      new VideoRegisteredEvent({
        videoRoot,
        creator,
        index: currentIndex,
      })
    );
  }
}
