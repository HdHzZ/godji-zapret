const fs = require('fs');
const path = require('path');
const {createCoreManifest,loadClubDeployment} = require('../src/club-deployment');
const root = path.resolve(__dirname,'..');
async function buildClub() {
  const version = require('../package.json').version;
  const source = path.join(root,'dist','win-unpacked');
  const output = path.join(root,'dist',`GodjiZapret-${version}-club`);
  if(!fs.existsSync(path.join(source,'GodjiZapret.exe'))) throw Error('Сначала выполните npm run build:installer');
  if(fs.existsSync(output)) throw Error('Папка клубного пакета уже существует: ' + output);
  await fs.promises.cp(source,output,{recursive:true,errorOnExist:true,force:false});
  const coreFiles = await createCoreManifest(path.join(output,'zapret-core'));
  const config = {schemaVersion:1,deploymentId:'godji-club',revision:version,coreFiles};
  await fs.promises.writeFile(path.join(output,'club.json'),JSON.stringify(config,null,2));
  loadClubDeployment({appDir:output,userDataPath:path.join(root,'dist','test-cache')});
  await fs.promises.copyFile(path.join(root,'docs','CLUB.md'),path.join(output,'CLUB.md'));
  console.log('Клубный пакет: ' + output);
  console.log('EXE запускается с игрового диска. Установщик на клиенте не нужен.');
}
buildClub().catch(error => {console.error(error.message);process.exitCode = 1;});
