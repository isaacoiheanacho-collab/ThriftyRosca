const {S3Client,PutObjectCommand,HeadObjectCommand,GetObjectCommand,DeleteObjectCommand}=require("@aws-sdk/client-s3");
const {getSignedUrl}=require("@aws-sdk/s3-request-presigner");
function client(){const required=["AWS_ACCESS_KEY_ID","AWS_SECRET_ACCESS_KEY","AWS_REGION","AWS_ENDPOINT_URL_S3","S3_BUCKET_NAME"];for(const k of required)if(!process.env[k])throw new Error("Storage is not configured");return new S3Client({region:process.env.AWS_REGION,endpoint:process.env.AWS_ENDPOINT_URL_S3,forcePathStyle:true,requestChecksumCalculation:"WHEN_REQUIRED",credentials:{accessKeyId:process.env.AWS_ACCESS_KEY_ID,secretAccessKey:process.env.AWS_SECRET_ACCESS_KEY}});}
const bucket=()=>process.env.S3_BUCKET_NAME;
async function signedUpload(key,type){return getSignedUrl(client(),new PutObjectCommand({Bucket:bucket(),Key:key,ContentType:type,ServerSideEncryption:"AES256"}),{expiresIn:300});}
async function head(key){return client().send(new HeadObjectCommand({Bucket:bucket(),Key:key}));}
async function signedDownload(key){return getSignedUrl(client(),new GetObjectCommand({Bucket:bucket(),Key:key}),{expiresIn:300});}
async function remove(key){return client().send(new DeleteObjectCommand({Bucket:bucket(),Key:key}));}
module.exports={signedUpload,head,signedDownload,remove};